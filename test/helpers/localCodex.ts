import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { CODEX_SKILLS } from "../../modal-template/image.js";
import { CodexRpc, type Params } from "../../src/codex/rpc.js";
import type { CommandRuntime } from "../../src/sandbox/types.js";
import { SANDBOX_TELEGRAM_FILES, SANDBOX_WORKSPACE } from "../../src/sandbox/paths.js";
import { responseEvents, type Reply } from "../../scripts/modal-check/responses.js";

export const accessToken = "test." + Buffer.from(JSON.stringify({
  exp: Math.floor(Date.now() / 1000) + 3600, sub: "test", email: "test@example.invalid",
  "https://api.openai.com/auth": { chatgpt_account_id: "testAccount", chatgpt_plan_type: "plus", chatgpt_user_id: "testUser" },
})).toString("base64url") + ".test";
export const credential = { auth_mode: "chatgpt", tokens: {
  account_id: "testAccount", access_token: accessToken, refresh_token: "private-refresh", id_token: accessToken,
} };

// Real pinned CLI and protocol. Only the upstream HTTP Responses endpoint is
// simulated. The process gets an empty temporary home and no host credentials.
export async function localCodex(respond: (request: Params, index: number, url: string, key: string | null) => Reply | Promise<Reply>, image?: Uint8Array,
  workspace?: { config: string; environments: string }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "app-server-test-"));
  const cwd = path.join(root, "workspace");
  await fs.mkdir(cwd);
  await fs.mkdir(path.join(root, "sessions"));
  const requests: Array<{ url: string; payload: Params; key: string | null }> = [];
  const imageRequests: Array<{ url: string; oauth: boolean }> = [];
  const methods: string[] = [];
  const mcp: { respond?: (method: string, params: Params) => Params } = {};
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 20,
    async fetch(req) {
      const url = new URL(req.url).pathname;
      if (url === "/backend-api/ps/mcp" && req.method === "POST" && mcp.respond) {
        const { id, method, params } = await req.json() as { id?: number; method: string; params: Params };
        if (id === undefined) return new Response(null, { status: 202 });
        const result = method === "initialize" ? {
          protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "codex_apps", version: "1" },
        } : mcp.respond(method, params);
        return Response.json({ jsonrpc: "2.0", id, result });
      }
      if (url === "/v1/images/generations" || url === "/v1/images/edits") {
        imageRequests.push({ url, oauth: req.headers.get("authorization") === "Bearer " + accessToken });
        if (!image) return Response.json({ error: { message: "Test image rejection" } }, { status: 403 });
        return Response.json({ created: Math.floor(Date.now()/1000), data: [{ b64_json: Buffer.from(image).toString("base64") }] });
      }
      if (url.includes("/models")) return Response.json({ models: [], data: [] });
      if (req.method === "GET") return new Response(null, { status: 426 });
      if (!url.includes("/responses")) return new Response(null, { status: 404 });
      let raw: Uint8Array = await req.bytes();
      if (req.headers.get("content-encoding") === "zstd") raw = Bun.zstdDecompressSync(raw);
      const payload = JSON.parse(new TextDecoder().decode(raw)) as Params;
      requests.push({ url, payload, key: req.headers.get("authorization") });
      const n = requests.length;
      const reply = await respond(payload, n, url, req.headers.get("authorization"));
      if (typeof reply === "object" && "status" in reply) {
        return Response.json({ error: { message: "Test rejection", type: "invalid_request_error" } }, { status: reply.status });
      }
      if (url.endsWith("/compact")) {
        return Response.json({ output: [{ type: "compaction", encrypted_content: "test_compaction" }] });
      }
      return new Response(responseEvents(reply, n), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  let launches = 0;
  const runtime: Pick<CommandRuntime, "withCodex"> = {
    async withCodex(scope, operation) {
      const home = path.join(root, "home-" + ++launches);
      await fs.mkdir(home);
      // Mirror the Modal allowlist without loading any of the operator's skills.
      if (workspace) await fs.writeFile(path.join(home, "environments.toml"), workspace.environments);
      else await Promise.all(CODEX_SKILLS.map(name =>
        fs.cp(path.join("skills", name, "SKILL.md"), path.join(home, "skills", name, "SKILL.md"))));
      await fs.rename(path.join(root, "sessions"), path.join(home, "sessions"));
      const config = workspace?.config ?? (await fs.readFile("modal-template/codex.toml", "utf8"))
        .replaceAll(SANDBOX_WORKSPACE, cwd).replaceAll("/home/user/.codex", home);
      const base = `http://127.0.0.1:${server.port}`;
      await fs.writeFile(path.join(home, "config.toml"), `openai_base_url="${base}/v1"\nchatgpt_base_url="${base}/backend-api"\n` + config);
      const cli = createRequire(import.meta.url).resolve("@openai/codex/bin/codex.js");
      const proc = spawn(process.execPath, [cli, "app-server", "--strict-config", "--stdio"], {
        cwd, env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH,
          HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost" },
      });
      const exit = new Promise<number>(resolve => proc.on("exit", code => resolve(code ?? -1)));
      const rpc = new CodexRpc({
        stdin: Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
        stdout: Readable.toWeb(proc.stdout) as unknown as ReadableStream<Uint8Array>,
        stderr: Readable.toWeb(proc.stderr) as unknown as ReadableStream<Uint8Array>,
        wait: () => exit, kill: async () => { proc.kill("SIGKILL"); },
      });
      const request = rpc.request.bind(rpc);
      rpc.request = (method, params, signal, ms) => {
        methods.push(method);
        const local = JSON.parse(JSON.stringify(params ?? {}).replaceAll(SANDBOX_WORKSPACE, cwd).replaceAll(SANDBOX_TELEGRAM_FILES, root));
        return request(method, local, signal, ms);
      };
      try {
        await rpc.initialize(scope.signal);
        return await operation(rpc);
      } finally {
        await rpc.close();
        await fs.rename(path.join(home, "sessions"), path.join(root, "sessions"));
        if (await Bun.file(path.join(home, "auth.json")).exists()) throw new Error("Credentials persisted in the sandbox.");
      }
    },
  };
  return { root, cwd, requests, imageRequests, methods, runtime, mcp, close: async () => {
    await server.stop(true);
    await fs.rm(root, { recursive: true, force: true });
  } };
}
