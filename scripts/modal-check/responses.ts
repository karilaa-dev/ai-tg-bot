// Shared fake Responses transport for the local CLI and the networkless Docker
// check. This file runs standalone under Node in the disposable container.
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";

type Params = Record<string, unknown>;
type ResponseItem = string | { name: string; arguments: object; inputTokens?: number } | { item: Params; inputTokens?: number };
export type Reply = ResponseItem | { status: number };

export function responseEvents(reply: ResponseItem, n: number) {
  const item = typeof reply === "string" ? {
    type: "message", id: "msg_" + n, role: "assistant", phase: "final_answer",
    content: [{ type: "output_text", text: reply }],
  } : "item" in reply ? reply.item : {
    type: "function_call", name: reply.name, id: "fc_" + n, call_id: "call_" + n,
    arguments: JSON.stringify(reply.arguments),
  };
  const frames: string[] = [];
  function send(type: string, data: Params) {
    frames.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  }
  send("response.created", { response: { id: "resp_" + n, status: "in_progress", output: [] } });
  // Search actions and message contents may arrive only with the completed item.
  const initial = item.type === "web_search_call" ? { action: undefined } : item.type === "message" ? { content: [] } : {};
  send("response.output_item.added", { item: { ...item, ...initial, status: "in_progress" }, output_index: 0 });
  if (typeof reply === "string") send("response.output_text.delta", { item_id: item.id, delta: reply, output_index: 0, content_index: 0 });
  send("response.output_item.done", { item: { ...item, status: "completed" }, output_index: 0 });
  const inputTokens = typeof reply === "string" ? 500 : reply.inputTokens ?? 500;
  send("response.completed", { response: { id: "resp_" + n, status: "completed", output: [], usage: {
    input_tokens: inputTokens, input_tokens_details: { cached_tokens: 100 }, output_tokens: 14,
    output_tokens_details: { reasoning_tokens: 3 }, total_tokens: inputTokens + 14,
  } } });
  return frames.join("");
}

const checkpoint = "fixture_compaction_marker";

function next(items: Params[]): ResponseItem {
  const input = JSON.stringify(items);
  if (items.at(-1)?.type === "compaction_trigger") return { item: { type: "compaction", id: "cmp_fixture",
    encrypted_content: input.includes("ORCHID-742") ? checkpoint : "no facts" } };
  if (input.includes(checkpoint)) return "ORCHID-742 Helsinki";
  if (!input.includes("ORCHID-742")) return "No saved context";
  if (!input.includes("call_1")) {
    const direct = JSON.stringify(items[0]?.tools ?? []);
    if (/collaboration|spawn_agent|list_agent_models|update_plan|create_goal|update_goal|get_goal/.test(direct)) {
      return "Agent, goal or planning tools exposed";
    }
    if (/generate-audio\/SKILL\.md|mcp__codex_apps__sound_/.test(input)) return "Sound exposed in API mode";
    if (/video-understanding\/SKILL\.md|video_understanding|video_view|video_read/.test(input)) return "Video tools exposed in API mode";
    if (!input.includes('"input_audio"') || !input.includes("data:audio/ogg;base64,")
      || !input.includes('"input_image"') || !input.includes("data:image/")) return "Missing native photo or recording";
    return { name: "search_thread", arguments: { query: "ORCHID" } };
  }
  if (!input.includes("command_fixture")) return { item: {
    type: "custom_tool_call", name: "exec", namespace: "functions", id: "shell_fixture", call_id: "command_fixture",
    input: `
      if (ALL_TOOLS.some(tool => /video_understanding|mcp__codex_apps__sound_|collaboration|spawn_agent|list_agent_models|update_plan|goals__/.test(tool.name))) throw Error("Disabled tools exposed")
      for (const name of ["list_mcp_resources", "list_mcp_resource_templates"]) {
        if (!tools[name]) continue
        try {
          await tools[name]({})
          throw Error("Resource catalog was accessible")
        } catch (error) {
          if (!String(error).includes("MCP resources are disabled for this chat.")) throw error
        }
      }
      text(await tools.exec_command({cmd:'printf checked > proof.txt'}))
    `,
  } };
  return "Done";
}

if (process.argv[1] === "docker-fixture") {
  const config = "/usr/local/share/ai-tg-bot/codex.toml";
  let n = 0;
  const server = createServer(async (req, res) => {
    // Tell the client to use the HTTP stream immediately on a WebSocket probe.
    if (req.method === "GET") {
      res.writeHead(426).end();
      return;
    }
    if (req.method !== "POST" || !req.url?.startsWith("/v1/responses") || req.headers.authorization !== "Bearer test-openai") {
      res.writeHead(404).end();
      return;
    }
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    const raw = Buffer.concat(body);
    const text = req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw;
    const payload = JSON.parse(text.toString());
    if (req.url.endsWith("/compact")) {
      const input = JSON.stringify(payload.input);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        output: [{ type: "compaction", encrypted_content: input.includes("ORCHID-742") ? checkpoint : "no facts" }],
      }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" }).end(responseEvents(next(payload.input), ++n));
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Cannot start the Responses fixture.");
    const url = "http://127.0.0.1:" + addr.port;
    writeFileSync(config, 'openai_base_url="' + url + '/v1"\nchatgpt_base_url="' + url + '/backend-api"\n' + readFileSync(config, "utf8"));
  });
  setTimeout(() => process.exit(0), 30 * 60_000).unref();
}
