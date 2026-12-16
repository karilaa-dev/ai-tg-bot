import type { ToolBuildInput } from "../../src/ai/tools/index.js";
import { callTool, dynamicTools } from "../../src/codex/tools.js";
import { asRecord } from "../../src/util/records.js";

// Exercise the same parameter validation and media conversion as item/tool/call.
export function testTools(bridge: { buildInput(): ToolBuildInput }) {
  const input = bridge.buildInput();
  return dynamicTools(input).flatMap(entry => {
    const namespace = "tools" in entry ? entry.name : undefined;
    return ("tools" in entry ? entry.tools : [entry]).map(spec => ({
      name: spec.name, namespace, parameters: spec.inputSchema,
      async execute(callId: string, args: unknown, signal = new AbortController().signal) {
        let details: unknown;
        const response = await callTool(input, { tool: spec.name, namespace, callId, arguments: args }, signal, event => {
          if (event.type === "tool_execution_end") details = asRecord(event.result)?.details;
        });
        return { details, content: response.contentItems, isError: !response.success };
      },
    }));
  });
}
