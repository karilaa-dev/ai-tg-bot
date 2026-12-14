import type { ImageContent, TextContent, TSchema } from "@earendil-works/pi-ai";
import { z } from "zod";
import type { InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createFinishResponseTool } from "../ai/tools/finishResponse.js";
import { buildTool, buildToolRegistry } from "../ai/tools/index.js";
import type { BotToolRegistry, ToolBuildInput } from "../ai/tools/types.js";
import { raceWithAbort } from "../files/cancel.js";
import { asRecord, safeJson } from "../util/records.js";
import { botToolPolicy } from "./toolPolicy.js";
import { researchOutputSchema } from "./researchSchemas.js";
import { toolResultFailed } from "./toolOutcome.js";

export interface PiToolBridge {
  buildInput(): ToolBuildInput;
  holdCommandActivity?(): void;
}

export function createPiToolAdapters(bridge: PiToolBridge): ToolDefinition[] {
  return Object.entries(buildToolRegistry(bridge.buildInput())).map(([name, tool]) => adaptTool(bridge, name, tool));
}

function adaptTool(bridge: PiToolBridge, name: string, definition: BotToolRegistry[string]): ToolDefinition {
  const outputSchema = researchOutputSchema(name);
  return {
    name,
    ...botToolPolicy(name),
    outputSchema,
    label: toolLabel(name),
    description: definition.description,
    parameters: z.toJSONSchema(definition.inputSchema, { io: "input" }) as TSchema,
    async execute(toolCallId, rawInput, signal) {
      const liveDefinition = buildTool(bridge.buildInput(), name);
      if (!liveDefinition) throw new Error(`Missing bot tool ${name}`);
      const parsed = await liveDefinition.inputSchema.safeParseAsync(rawInput);
      if (!parsed.success) throw new Error(`Invalid ${name} input: ${parsed.error.message}`);
      const needsWorkspace = name !== "finish_response"
        || ("files" in parsed.data && Array.isArray(parsed.data.files) && parsed.data.files.length > 0);
      if (liveDefinition.holdsCommandActivity && needsWorkspace) bridge.holdCommandActivity?.();
      const output = await raceWithAbort(liveDefinition.execute(parsed.data, signal), signal);
      let content: Array<TextContent | ImageContent> = [];
      if (liveDefinition.toModelOutput) {
        try {
          const modelOutput = await liveDefinition.toModelOutput({
            toolCallId,
            input: parsed.data,
            output,
          });
          content = piContentFromModelOutput(modelOutput);
        } catch {
          // A model-output formatting failure must not erase a completed tool result.
        }
      }
      let details: unknown = output;
      if (liveDefinition.toToolDetails) {
        try {
          details = await liveDefinition.toToolDetails({
            toolCallId,
            input: parsed.data,
            output,
          });
        } catch {
          // Details are persistence-only metadata and must not fail a completed tool call.
          details = { details_unavailable: true };
        }
      }
      if (!content.length) {
        // Image tools keep base64 bytes in their raw output. A failed
        // formatter must never serialize those bytes as text for the model.
        const fallback = liveDefinition.toModelOutput && liveDefinition.toToolDetails
          ? { warning: "Preview unavailable. Inspect the result before proceeding.", details }
          : output;
        content = [{ type: "text", text: safeJson(fallback) }];
      }
      return {
        content, details, usage: liveDefinition.usage?.(output),
        ...(outputSchema ? { structuredContent: JSON.parse(safeJson(output)) } : {}),
        ...(toolResultFailed(output) ? { isError: true } : {}),
        ...(name === "finish_response" && asRecord(output)?.completed === true ? { terminate: true } : {}),
      };
    },
  } as ToolDefinition;
}

export function createFinishResponseGuard(bridge: PiToolBridge & { origin: NonNullable<ToolBuildInput["origin"]> }): InlineExtension {
  return {
    name: "finish-response-guard",
    factory: (pi) => {
      // A correction can switch clients while Pi is still running. Register
      // the updated schema before validating or executing the next tool call.
      let origin: ToolBuildInput["origin"];
      const syncClient = () => {
        if (origin === bridge.origin) return;
        pi.registerTool(adaptTool(bridge, "finish_response", createFinishResponseTool(bridge.buildInput())));
        origin = bridge.origin;
      };
      syncClient();
      let blocked = new Set<string>();
      pi.on("before_agent_start", syncClient);
      pi.on("turn_start", () => { blocked.clear(); syncClient(); });
      pi.on("session_before_compact", syncClient);
      pi.on("message_end", (event) => {
        if (event.message.role !== "assistant") return;
        const calls = event.message.content.filter((part) => part.type === "toolCall");
        if (calls.length > 1 && calls.some((call) => call.name === "finish_response")) {
          blocked = new Set(calls.map((call) => call.id));
        }
      });
      pi.on("tool_call", (event) => blocked.has(event.toolCallId)
        ? { block: true, reason: "finish_response must be the sole tool in its response. No tools in this batch ran; finish other work first." }
        : undefined);
    },
  };
}

function piContentFromModelOutput(modelOutput: unknown): Array<TextContent | ImageContent> {
  const output = asRecord(modelOutput);
  if (!output) return [];
  if (output.type === "json" || output.type === "error-json") {
    return [{ type: "text", text: safeJson(output.value) }];
  }
  if (output.type === "text" || output.type === "error-text") {
    return [{ type: "text", text: String(output.value ?? "") }];
  }
  if (output.type !== "content" || !Array.isArray(output.value)) return [];
  const items: Array<TextContent | ImageContent> = [];
  for (const part of output.value) {
    const record = asRecord(part);
    if (!record) continue;
    if (record.type === "text") {
      items.push({ type: "text", text: String(record.text ?? "") });
    } else if (record.type === "image-data" && typeof record.data === "string") {
      items.push({
        type: "image",
        data: record.data,
        mimeType: typeof record.mediaType === "string" ? record.mediaType : "image/*",
      });
    } else {
      items.push({ type: "text", text: safeJson(record) });
    }
  }
  return items;
}

function toolLabel(name: string): string {
  return name.split("_").map((part) => part[0]!.toUpperCase() + part.slice(1)).join(" ");
}
