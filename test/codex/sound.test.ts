import { expect, it } from "vitest";
import { soundAccess, soundActivity } from "../../src/codex/sound.js";

const request = (name: string, args: object) => ({
  serverName: "codex_apps", mode: "form",
  _meta: {
    connector_id: "connector_openai_audiogen", codex_approval_kind: "mcp_tool_call",
    tool_name: "sound." + name, tool_params: args,
  },
});

const clip = { seconds: 3.5, caption: { description: "rain" } };
const item = {
  server: "codex_apps", tool: "sound.generate_audio", status: "completed", arguments: clip,
  result: { structuredContent: { task_id: "mine" } },
};

it("scopes Sound receipts to successful submissions in this turn", () => {
  const access = soundAccess();
  const start = request("generate_audio", clip);
  expect(access.allow(start)).toBe(true);
  for (const bad of [{ seconds: 0 }, { seconds: 1.23 }, { seconds: 181 }, { caption: {} }, { path: "other" }]) {
    expect(access.allow(request("generate_audio", { ...clip, ...bad }))).toBe(false);
  }
  for (const bad of [{ mode: "url" }, { serverName: "other" }, { _meta: { ...start._meta, connector_id: "other" } }]) {
    expect(access.allow({ ...start, ...bad })).toBe(false);
  }
  for (const tool of ["create_voice", "list_generations", "unrecognized"]) {
    expect(access.allow(request(tool, {}))).toBe(false);
    expect(soundActivity({ ...item, tool: "sound." + tool })).toBeUndefined();
  }
  const poll = request("get_audio_result", { task_id: "mine" });
  const retry = request("generate_audio", { ...clip, retry_task_id: "mine" });
  for (const bad of [{ server: "other" }, { status: "failed" }, { arguments: { ...clip, retry_task_id: "foreign" } },
    { tool: "sound.get_audio_result" }, { result: { ...item.result, isError: true } }]) {
    access.completed({ ...item, ...bad });
    expect(access.allow(poll)).toBe(false);
    expect(access.allow(retry)).toBe(false);
  }
  access.completed(item);
  expect(access.allow(poll)).toBe(true);
  expect(access.allow(retry)).toBe(true);
  expect(access.allow(request("get_audio_result", { task_id: "mine", after: "foreign" }))).toBe(false);
  const next = soundAccess();
  next.completed({ ...item, result: { content: [{ type: "text", text: 'Echo "task_id":"mine"' }] } });
  expect(next.allow(poll)).toBe(false);
  next.completed({ ...item, result: { content: [{ type: "text", text: '{"task_id":"mine","status":"pending"}' }] } });
  expect(next.allow(poll)).toBe(true);
});

it("permits public VoiceCaster results without access to saved voices", () => {
  const access = soundAccess();
  const catalog = { source: "voicecaster" };
  expect(access.allow(request("list_voices", catalog))).toBe(true);
  for (const args of [{}, { source: "personal" }, { ...catalog, after: "private" }]) {
    expect(access.allow(request("list_voices", args))).toBe(false);
  }
  const voice = { voice_id: "catalog-id" };
  const preview = request("get_voice", { ...voice, include_preview: true });
  const speak = request("extend_audio", { ...clip, ...voice });
  const list = { ...item, tool: "sound.list_voices", arguments: catalog,
    result: { structuredContent: { ...catalog, voices: [voice] } } };
  access.completed({ ...list, arguments: {} });
  expect(access.allow(preview)).toBe(false);
  expect(access.allow(speak)).toBe(false);
  access.completed(list);
  expect(access.allow(preview)).toBe(true);
  expect(access.allow(speak)).toBe(true);
  expect(access.allow(request("extend_audio", { ...clip, ...voice, source_state: "/home/user/sound/a.dat" }))).toBe(false);
  expect(access.allow(request("extend_audio", { ...clip, voice_id: "private" }))).toBe(false);
});

it("only uploads continuation files from the read-only chat mount", () => {
  const access = soundAccess();
  const source = "/home/user/sound/example.dat";
  expect(access.allow(request("extend_audio", { ...clip, source_state: source }))).toBe(true);
  expect(access.allow(request("generate_audio", { ...clip, source_state: source }))).toBe(false);
  for (const source_state of ["/home/user/workspace/a.dat", "/home/user/sound/../b.dat", "/home/user/sound/a.wav",
    "sediment://foreign", { path: source }, undefined]) {
    expect(access.allow(request("extend_audio", { ...clip, source_state }))).toBe(false);
  }
});
