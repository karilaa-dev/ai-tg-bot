import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFinishResponseTool } from "../../src/ai/tools/finishResponse.js";
import { createGenerateSpeechTool } from "../../src/ai/tools/generateSpeech.js";
import { createVideoViewTool } from "../../src/ai/tools/videoView.js";
import { createInspectMediaTool } from "../../src/ai/tools/inspectMedia.js";
import type { ToolBuildInput } from "../../src/ai/tools/types.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { sampleVideo } from "../../src/video/view.js";
import { classifyFile } from "../../src/files/ingest.js";
import { MAX_FILE_BYTES } from "../../src/files/limits.js";
import { OutgoingFiles } from "../../src/files/outgoingFiles.js";
import { telegramFileSource } from "../../src/files/telegramSource.js";
import { createPiToolAdapters } from "../../src/pi/toolAdapter.js";
import { audioFixture } from "../helpers/audio.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";

const mp4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
let input: ToolBuildInput;
let fetchMock: ReturnType<typeof vi.fn>;
let fileId: string;

beforeEach(async () => {
  const config = loadTestConfig({ FILE_STORAGE_PATH: await mkdtemp(path.join(os.tmpdir(), "media-tools-")) });
  const db = createDatabase(config);
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  const user = await repos.users.ensure({ tgId: 812, lang: "en" });
  const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
  const message = await repos.messages.insert({ threadId: thread.id, role: "user", kind: "file", content: {}, textPlain: "What can you hear?" });
  const bytes = audioFixture();
  const file = await repos.files.insertFile({
    userId: user.tg_id, threadId: thread.id, messageId: message.id, type: "audio", mimeType: "audio/ogg",
    extractionStatus: "source_only", name: "recording.ogg", size: bytes.length, isInline: false,
  });
  fileId = file.id;
  const source = telegramFileSource({ fileId: "test-voice" });
  await repos.files.rememberTelegramObservation(fileId, source, {
    direction: "inbound", mediaKind: "voice", telegramMessageId: 5, refs: [{ fileId: "test-voice", primary: true }],
  });
  input = {
    config, db, repos, user, thread, responseDraft: { text: "" },
    inspectCodexMedia: vi.fn(async () => ({
      provider: "codex", model: "gpt-6.3-astra", answer: "One tone.", truncated: false,
      usage: { input: 12, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 17,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    })),
    resolveFile: vi.fn(async () => ({ bytes, size: bytes.length, contentSha256: "hash", mimeType: "audio/ogg", source })),
  };
  input.outgoingFiles = new OutgoingFiles(input);
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await input.outgoingFiles?.dispose();
  await input.db.destroy();
  await rm(input.config.FILE_STORAGE_PATH, { recursive: true, force: true });
});

function adapter(name: string) {
  return createPiToolAdapters({ buildInput: () => input }).find(tool => tool.name === name)!;
}

describe("inspect_media", () => {
  const question = "Is there music?";
  it("only sends the selected recording to Astra and returns bounded text to Pi", async () => {
    const tool = adapter("inspect_media");
    expect(tool).toMatchObject({ defaultActive: false, exposure: "model-only", executionMode: "sequential" });
    expect(input.resolveFile).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    const result = await tool.execute("call", { file_id: fileId, question }, undefined, undefined, {} as never);
    expect(input.inspectCodexMedia).toHaveBeenCalledExactlyOnceWith({
      format: "ogg", data: audioFixture().toString("base64"), question,
    }, undefined);
    expect(result.details).toMatchObject({ provider: "codex", answer: "One tone.", truncated: false });
    expect(JSON.stringify(result)).not.toContain(audioFixture().toString("base64"));
    expect(result.usage).toMatchObject({ totalTokens: 17 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never falls back to another provider when Codex is missing or fails", async () => {
    const args = { file_id: fileId, question };
    const noCodex = createInspectMediaTool({ ...input, inspectCodexMedia: undefined });
    await expect(noCodex.execute(args)).resolves.toMatchObject({ error: expect.stringContaining("Codex OAuth") });
    expect(input.resolveFile).not.toHaveBeenCalled();
    vi.mocked(input.inspectCodexMedia!).mockRejectedValueOnce(new Error("Codex is unavailable"));
    await expect(createInspectMediaTool(input).execute(args)).resolves.toMatchObject({ error: expect.stringContaining("Codex is unavailable") });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps cancellation local to the Codex request", async () => {
    const controller = new AbortController();
    vi.mocked(input.inspectCodexMedia!).mockImplementationOnce(async (_audio, signal) => {
      controller.abort(new Error("cancel audio"));
      throw signal?.reason;
    });
    await expect(createInspectMediaTool(input).execute({ file_id: fileId, question }, controller.signal)).rejects.toThrow("cancel audio");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("distinguishes audio-only WebM in the workspace from a video with an audio track", async () => {
    const bytes = audioFixture("webm");
    const video = Buffer.concat([bytes, Buffer.from("V_VP9")]);
    expect(classifyFile("sound.webm", "", bytes)).toBe("audio");
    expect(classifyFile("movie.webm", "video/webm", video)).toBe("other");
    const runtime = workspaceRuntime();
    input.commandRuntime = runtime;
    runtime.put("/sound.webm", bytes);
    runtime.put("/movie.webm", video);
    const tool = createInspectMediaTool(input);
    await expect(tool.execute({ path: "/sound.webm", question })).resolves.toMatchObject({ answer: "One tone." });
    expect(input.inspectCodexMedia).toHaveBeenCalledWith(expect.objectContaining({ format: "webm" }), undefined);
    await expect(tool.execute({ path: "/movie.webm", question })).resolves.toMatchObject({ error: expect.stringContaining("Use video_view") });
    expect(input.inspectCodexMedia).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects invalid sources, hidden files and invalid signatures before upload", async () => {
    const tool = createInspectMediaTool(input);
    expect(tool.inputSchema.safeParse({ question }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ question, file_id: fileId, path: "/x" }).success).toBe(false);
    const thread = await input.repos.threads.create({ userId: input.user.tg_id, topicId: null, title: "Other thread" });
    expect(await createInspectMediaTool({ ...input, thread }).execute({ file_id: fileId, question })).toMatchObject({ error: expect.stringMatching(/not found/) });
    expect(input.resolveFile).not.toHaveBeenCalled();
    const runtime = workspaceRuntime();
    runtime.put("/unknown", Buffer.from("text"));
    input.commandRuntime = runtime;
    await expect(tool.execute({ path: "/unknown", question })).resolves.toHaveProperty("error");
    expect(input.inspectCodexMedia).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects chat videos before downloading them even if an API key exists in the environment", async () => {
    vi.stubEnv("OPENAI_API_KEY", "unused-key");
    try {
      const message = await input.repos.messages.insert({ threadId: input.thread.id, role: "user", kind: "file", content: {}, textPlain: "Video" });
      const video = await input.repos.files.insertFile({
        userId: input.user.tg_id, threadId: input.thread.id, messageId: message.id, type: "other", mimeType: "video/mp4",
        extractionStatus: "source_only", name: "movie.mp4", size: mp4.length, isInline: false,
      });
      await input.repos.files.rememberTelegramObservation(video.id, telegramFileSource({ fileId: "test-video" }), {
        direction: "inbound", mediaKind: "document", telegramMessageId: 7, refs: [{ fileId: "test-video", primary: true }],
      });
      await expect(createInspectMediaTool(input).execute({ file_id: video.id, question })).resolves.toMatchObject({
        error: expect.stringContaining("Use video_view"),
      });
      expect(input.resolveFile).not.toHaveBeenCalled();
      expect(input.inspectCodexMedia).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects known videos before workspace access and disguised MP4s before any analysis request", async () => {
    const runtime = workspaceRuntime();
    input.commandRuntime = runtime;
    const tool = createInspectMediaTool(input);
    const unavailable = { error: expect.stringContaining("Use video_view") };
    await expect(tool.execute({ path: "/clip.mp4", question })).resolves.toMatchObject(unavailable);
    expect(runtime.readWorkspaceFile).not.toHaveBeenCalled();
    runtime.put("/clip.mp3", mp4);
    await expect(tool.execute({ path: "/clip.mp3", question })).resolves.toMatchObject(unavailable);
    expect(input.inspectCodexMedia).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("generate_speech", () => {
  it("queues one playable MP3 for finish_response without a sandbox or inline media", async () => {
    const bytes = audioFixture("mp3");
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(bytes)));
    const tool = adapter("generate_speech");
    expect(tool).toMatchObject({ defaultActive: false, exposure: "model-only", executionMode: "sequential" });
    const text = "[excited] Привет!";
    const result = await tool.execute("call", { text }, undefined, undefined, {} as never);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://openrouter.ai/api/v1/audio/speech");
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      model: "fish-audio/s3-pro:free", input: text, response_format: "mp3", provider: { only: ["fish-audio"] },
    });
    expect(JSON.stringify(result)).not.toContain(bytes.toString("base64"));
    const [file] = input.outgoingFiles!.ready;
    expect(file).toMatchObject({ type: "audio", mimeType: "audio/mpeg", delivery: "voice", data: bytes });
    expect(result.details).toMatchObject({ attached: true, file_id: file!.fileId });
    expect(await createFinishResponseTool(input).execute({})).toMatchObject({ completed: true, file_ids: [file!.fileId] });
  });

  it("saves a requested voice as a workspace-only asset", async () => {
    input.config.OPENROUTER_SPEECH_MODEL = "fish-audio/s3-pro";
    const runtime = workspaceRuntime();
    input.commandRuntime = runtime;
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(audioFixture("mp3"))));
    const result = await createGenerateSpeechTool(input).execute({ text: "Hello", voice: "known-id", delivery: "workspace" });
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({ voice: "known-id", model: "fish-audio/s3-pro" });
    expect(result).toMatchObject({ attached: false, path: expect.stringMatching(/\/assets\/speech-.*\.mp3$/) });
    if (!("path" in result)) throw new Error("Missing speech file");
    expect(runtime.files.get(result.path)).toEqual(audioFixture("mp3"));
    expect(input.outgoingFiles!.ready).toHaveLength(0);
  });

  it("releases the queue reservation on cancellation and can then deliver an MP3 document", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(async (_url, options) => {
      controller.abort(new Error("cancel speech"));
      options.signal.throwIfAborted();
    }).mockResolvedValueOnce(new Response(new Uint8Array(audioFixture("mp3"))));
    const tool = createGenerateSpeechTool(input);
    await expect(tool.execute({ text: "First" }, controller.signal)).rejects.toThrow("cancel speech");
    expect(input.outgoingFiles!.ready).toHaveLength(0);
    await expect(tool.execute({ text: "Second", delivery: "document" })).resolves.toMatchObject({ attached: true, delivery: "document" });
    expect(input.outgoingFiles!.ready).toMatchObject([{ type: "audio", delivery: "document" }]);
  });

  it("rejects invalid, oversized or failed synthesis without queuing anything", async () => {
    const tool = createGenerateSpeechTool(input);
    expect(tool.inputSchema.safeParse({ text: " " }).success).toBe(false);
    fetchMock.mockResolvedValueOnce(Response.json({ error: "private" }))
      .mockResolvedValueOnce(new Response("", { headers: { "content-length": String(MAX_FILE_BYTES + 1) } }))
      .mockResolvedValueOnce(new Response("private", { status: 429 }));
    for (let i = 0; i < 3; i++) {
      expect(await tool.execute({ text: "Test" })).toMatchObject({ error: expect.not.stringContaining("private") });
    }
    expect(input.outgoingFiles!.ready).toHaveLength(0);
  });
});

describe("video_view", () => {
  it("requires one visible source and validates the requested window before accessing media", async () => {
    const tool = createVideoViewTool(input);
    expect(tool.inputSchema.safeParse({}).success).toBe(false);
    expect(tool.inputSchema.safeParse({ file_id: fileId, path: "/x" }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ path: "/x", start: 3, end: 2 }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ path: "/x", fps: 61 }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ path: "/x", resolution: 4096 }).success).toBe(false);
    const thread = await input.repos.threads.create({ userId: input.user.tg_id, topicId: null, title: "Hidden" });
    await expect(createVideoViewTool({ ...input, thread }).execute({ file_id: fileId })).resolves.toMatchObject({ error: expect.stringContaining("not found") });
    expect(input.resolveFile).not.toHaveBeenCalled();
    expect(input.inspectCodexMedia).not.toHaveBeenCalled();
  });

  it("does not read or upload video when Codex is unavailable, even with another API key", async () => {
    vi.stubEnv("OPENAI_API_KEY", "unused-key");
    try {
      const tool = createVideoViewTool({ ...input, inspectCodexMedia: undefined });
      await expect(tool.execute({ file_id: fileId })).resolves.toMatchObject({ error: expect.stringContaining("Codex OAuth") });
      expect(input.resolveFile).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("rejects unrelated input and cancellation before decoding", async () => {
    await expect(sampleVideo(audioFixture(), {})).rejects.toThrow("Expected MP4");
    await expect(sampleVideo(mp4, {}, AbortSignal.abort(new Error("stopped")))).rejects.toThrow("stopped");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))("local video sampling", () => {
  let clip: Buffer;
  let silent: Buffer;
  beforeAll(() => {
    const source = ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=240x160:rate=12:duration=3"];
    clip = execFileSync("ffmpeg", [
      ...source, "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-c:v", "mpeg4", "-c:a", "aac",
      "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
    ]);
    silent = execFileSync("ffmpeg", [
      ...source, "-c:v", "libvpx", "-threads", "1", "-f", "webm", "-live", "0", "pipe:1",
    ]);
  });

  it("reads only metadata for [] without invoking a model", async () => {
    const message = await input.repos.messages.insert({ threadId: input.thread.id, role: "user", kind: "file", content: {}, textPlain: "Video" });
    const video = await input.repos.files.insertFile({
      userId: input.user.tg_id, threadId: input.thread.id, messageId: message.id, type: "other", mimeType: "video/mp4",
      extractionStatus: "source_only", name: "clip.mp4", size: clip.length, isInline: false,
    });
    const source = telegramFileSource({ fileId: "test-video" });
    await input.repos.files.rememberTelegramObservation(video.id, source, {
      direction: "inbound", mediaKind: "document", telegramMessageId: 7, refs: [{ fileId: "test-video", primary: true }],
    });
    vi.mocked(input.resolveFile!).mockResolvedValueOnce({ bytes: clip, size: clip.length, contentSha256: "hash", mimeType: "video/mp4", source });
    const tool = createVideoViewTool({ ...input, inspectCodexMedia: undefined });
    const result = await tool.execute({ file_id: video.id, modalities: [] });
    expect(input.resolveFile).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ width: 240, height: 160, has_audio: true, source_fps: expect.closeTo(12, 0), frame_count: 0,
      audio_status: "not_requested", analyzed: false, next_cursor: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("samples only the requested interval, keeping images and sound out of tool history", async () => {
    const runtime = workspaceRuntime();
    runtime.put("/clip.mp4", clip);
    input.commandRuntime = runtime;
    const tool = adapter("video_view");
    expect(tool).toMatchObject({ defaultActive: false, exposure: "model-only", executionMode: "sequential" });
    const result = await tool.execute("call", {
      path: "/clip.mp4", start: 1, end: 2, fps: 2, modalities: ["frames", "audio"], question: "What happens?",
    }, undefined, undefined, {} as never);
    expect(result.details).toMatchObject({ provider: "codex", answer: "One tone.", window_seconds: [1, 2],
      frame_count: 2, frame_times_seconds: [1, 1.5], audio_status: "included", next_cursor: null });
    expect(result.usage).toMatchObject({ totalTokens: 17 });
    const [media] = vi.mocked(input.inspectCodexMedia!).mock.calls[0]!;
    if (!("samples" in media)) throw new Error("Missing video samples");
    expect(media.question).toBe("What happens?");
    expect(media.samples.frames[0]!.jpeg.subarray(0, 2).toString("hex")).toBe("ffd8");
    expect(media.samples.audio!.length).toBeGreaterThan(1000);
    expect(JSON.stringify(result)).not.toMatch(/jpeg|base64|samples|data:audio/);
    expect(JSON.stringify(result)).not.toContain(media.samples.frames[0]!.jpeg.toString("base64").slice(0, 40));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("starts sparse and silent, then pages dense windows without overlapping samples", async () => {
    const overview = await sampleVideo(clip, {});
    expect(overview.metadata).toMatchObject({ frame_count: 10, audio_status: "not_requested", next_cursor: null });
    expect(overview.samples.audio).toBeUndefined();
    const first = await sampleVideo(clip, { fps: 6, end: 2.5 });
    expect(first.metadata).toMatchObject({ frame_count: 12, window_seconds: [0, 2], next_cursor: 2 });
    const last = await sampleVideo(clip, { fps: 6, end: 2.5, cursor: first.metadata.next_cursor! });
    expect(last.metadata).toMatchObject({ frame_count: 3, window_seconds: [2, 2.5], next_cursor: null });
    expect(last.samples.frames[0]!.seconds).toBe(2);
  }, 20_000);

  it("handles a longer soundtrack and limits dense sampling to the video frame rate", async () => {
    const tail = await sampleVideo(clip, { start: 3.25, modalities: ["frames", "audio"], fps: 60 });
    expect(tail.metadata).toMatchObject({ frame_count: 0, next_cursor: null, audio_status: "included" });
    await expect(sampleVideo(clip, { start: 3.25 })).rejects.toThrow("outside the recording");
    const dense = await sampleVideo(clip, { fps: 60, end: 0.5 });
    expect(dense.metadata).toMatchObject({ frame_count: 6, next_cursor: null });
  });

  it("reports missing WebM audio without asking a model to guess", async () => {
    const runtime = workspaceRuntime();
    runtime.put("/silent.webm", silent);
    const result = await createVideoViewTool({ ...input, commandRuntime: runtime }).execute({ path: "/silent.webm", modalities: ["audio"] });
    expect(result).toMatchObject({ analyzed: false, frame_count: 0, has_audio: false, duration_seconds: expect.closeTo(3, 0), audio_status: "no_track" });
    expect(input.inspectCodexMedia).not.toHaveBeenCalled();
  });

  it("never falls back after a Codex video failure", async () => {
    const runtime = workspaceRuntime();
    runtime.put("/clip.mp4", clip);
    vi.mocked(input.inspectCodexMedia!).mockRejectedValueOnce(new Error("Codex is unavailable"));
    const result = await createVideoViewTool({ ...input, commandRuntime: runtime }).execute({ path: "/clip.mp4", modalities: ["audio"] });
    expect(result).toMatchObject({ error: expect.stringContaining("Codex is unavailable") });
    expect(input.inspectCodexMedia).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
