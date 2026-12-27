import { expect, it } from "vitest";
import { videoAccess, videoActivity } from "../../src/codex/video.js";
import { SANDBOX_TELEGRAM_FILES } from "../../src/sandbox/paths.js";

const video = { id: "8819897a-b7a7-449d-ab1b-24a5b53f1aeb", name: "clip.mp4" };
const path = `${SANDBOX_TELEGRAM_FILES}/${video.id}--clip.mp4`;
const reference = "sediment://file_example";
const request = (name: string, args: Record<string, unknown>) => ({
  serverName: "codex_apps", mode: "form",
  _meta: {
    connector_id: "connector_openai_video_tool", codex_approval_kind: "mcp_tool_call",
    tool_name: "video_understanding." + name, tool_params: args,
  },
});

it("allows metadata for exact, visible, read-only chat paths irrespective of extension", () => {
  expect(videoAccess(() => false).allow(request("get_metadata", { path }))).toBe(false);
  const access = videoAccess(candidate => candidate === path);
  const ok = request("get_metadata", { path });
  expect(access.allow(ok)).toBe(true);
  const staged = SANDBOX_TELEGRAM_FILES + "/.tool-example.bin";
  expect(videoAccess(candidate => candidate === staged).allow(request("get_metadata", { path: staged }))).toBe(true);
  expect(access.allow({ ...ok, mode: "url" })).toBe(false);
  expect(access.allow({ ...ok, serverName: "other" })).toBe(false);
  expect(access.allow({ ...ok, _meta: { ...ok._meta, connector_id: "other" } })).toBe(false);
  expect(access.allow(request("get_metadata", { path, file: {} }))).toBe(false);
  expect(access.allow(request("video_tool_mock_media", { path }))).toBe(false);
  for (const bad of ["/etc/passwd", path + "/../clip.mp4", { url: path }, "/home/user/workspace/clip.mp4", reference]) {
    expect(access.allow(request("get_metadata", { path: bad }))).toBe(false);
  }
});

it("requires a successful native upload in this turn before a video reference can be read", () => {
  const access = videoAccess(candidate => candidate === path);
  const page = request("video_view", { source_ref: reference, modalities: ["audio", "frames"], cursor: "page" });
  const item = {
    server: "codex_apps", tool: "video_understanding.get_metadata", status: "completed", arguments: { path },
    result: { structuredContent: { source_ref: reference } },
  };
  expect(access.allow(page)).toBe(false);
  for (const invalid of [{ arguments: { path: "/other" } }, { tool: "other" }, { status: "failed" }, { server: "other" }]) {
    access.completed({ ...item, ...invalid });
    expect(access.allow(page)).toBe(false);
  }
  access.completed(item);
  expect(access.allow(page)).toBe(true);
  expect(access.allow(request("video_view", { source_ref: reference, path: "/other" }))).toBe(false);
  expect(access.allow(request("video_view", { source_ref: "sediment://file_other" }))).toBe(false);
  expect(videoAccess(candidate => candidate === path).allow(page)).toBe(false);
});

it("recognizes both native video activity names without showing other MCP tool identifiers", () => {
  const tool = "video_understanding.video_view";
  expect(videoActivity({ server: "codex_apps", tool })).toBe("video_view");
  expect(videoActivity({ server: "codex_apps", tool: "video_understanding.get_metadata" })).toBe("get_metadata");
  expect(videoActivity({ server: "codex_apps", tool: reference })).toBeUndefined();
  expect(videoActivity({ server: "other", tool })).toBeUndefined();
});
