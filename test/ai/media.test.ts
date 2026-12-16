import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPrepareResponseTool } from "../../src/ai/tools/prepareResponse.js";
import { createGenerateSpeechTool } from "../../src/ai/tools/generateSpeech.js";
import { createGenerateImageTool } from "../../src/ai/tools/generateImage.js";
import { createInspectMediaTool } from "../../src/ai/tools/inspectMedia.js";
import { callTool } from "../../src/codex/tools.js";
import type { ToolBuildInput } from "../../src/ai/tools/types.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { classifyFile } from "../../src/files/ingest.js";
import { MAX_FILE_BYTES } from "../../src/files/limits.js";
import { OutgoingFiles } from "../../src/files/outgoingFiles.js";
import { telegramFileSource } from "../../src/files/telegramSource.js";
import { testTools } from "../helpers/codexTools.js";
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
  return testTools({ buildInput: () => input }).find(tool => tool.name === name)!;
}

it.each(["native", "off", undefined] as const)("rejects stale Images API tools before billing (%s)", async imageGeneration => {
  input.imageGeneration = imageGeneration;
  const emit = vi.fn();
  const args = { prompt: "Edit this photo", references: [{ file_id: fileId }] };
  expect(input.config.OPENAI_API_KEY).toBeTruthy();
  expect(adapter("generate_image")).toBeUndefined();
  const result = await callTool(input, {
    namespace: "images", tool: "generate_image", callId: "stale", arguments: args,
  }, new AbortController().signal, emit);
  expect(result.success).toBe(false);
  expect(emit).not.toHaveBeenCalled();
  await expect(createGenerateImageTool(input).execute(args)).resolves.toMatchObject({ error: expect.stringContaining("unavailable") });
  expect(input.resolveFile).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

describe("inspect_media", () => {
  it.each(["native", "off", "api"] as const)("rejects inherited local video calls before reading media (%s)", async imageGeneration => {
    input.imageGeneration = imageGeneration;
    const runtime = workspaceRuntime();
    input.commandRuntime = runtime;
    const emit = vi.fn();
    for (const tool of ["get_metadata", "video_view"]) {
      expect(adapter(tool)).toBeUndefined();
      const result = await callTool(input, {
        namespace: "video_understanding", tool, callId: "stale", arguments: { path: "/clip.mp4" },
      }, new AbortController().signal, emit);
      expect(result.success).toBe(false);
    }
    expect(emit).not.toHaveBeenCalled();
    await expect(createInspectMediaTool(input).execute({ path: "/clip.mp4" })).resolves.toMatchObject({
      error: expect.stringContaining("Only standalone recordings"),
    });
    expect(runtime.readWorkspaceFile).not.toHaveBeenCalled();
    expect(input.resolveFile).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns scoped native audio, without a second inference request or raw bytes in tool activity", async () => {
    const tool = adapter("inspect_media");
    expect(tool.namespace).toBe("audio");
    const result = await tool.execute("call", { file_id: fileId });
    expect(result.content).toEqual([{ type: "inputAudio", audioUrl: "data:audio/ogg;base64," + audioFixture().toString("base64") }]);
    expect(result.details).toEqual({ mediaType: "audio/ogg" });
    expect(input.resolveFile).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cancels before reading the recording", async () => {
    await expect(createInspectMediaTool(input).execute({ file_id: fileId }, AbortSignal.abort(new Error("cancel audio")))).rejects.toThrow("cancel audio");
    expect(input.resolveFile).not.toHaveBeenCalled();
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
    await expect(tool.execute({ path: "/sound.webm" })).resolves.toMatchObject({ mediaType: "audio/webm" });
    await expect(tool.execute({ path: "/movie.webm" })).resolves.toMatchObject({ error: expect.stringContaining("Only standalone recordings") });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects invalid sources, hidden files and invalid signatures before upload", async () => {
    const tool = createInspectMediaTool(input);
    expect(tool.inputSchema.safeParse({}).success).toBe(false);
    expect(tool.inputSchema.safeParse({ file_id: fileId, path: "/x" }).success).toBe(false);
    const thread = await input.repos.threads.create({ userId: input.user.tg_id, topicId: null, title: "Other thread" });
    expect(await createInspectMediaTool({ ...input, thread }).execute({ file_id: fileId })).toMatchObject({ error: expect.stringMatching(/not found/) });
    expect(input.resolveFile).not.toHaveBeenCalled();
    const runtime = workspaceRuntime();
    runtime.put("/unknown", Buffer.from("text"));
    input.commandRuntime = runtime;
    await expect(tool.execute({ path: "/unknown" })).resolves.toHaveProperty("error");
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
      await expect(createInspectMediaTool(input).execute({ file_id: video.id })).resolves.toMatchObject({
        error: expect.stringContaining("Only standalone recordings"),
      });
      expect(input.resolveFile).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects known videos before workspace access and disguised MP4s before any analysis request", async () => {
    const runtime = workspaceRuntime();
    input.commandRuntime = runtime;
    const tool = createInspectMediaTool(input);
    const unavailable = { error: expect.stringContaining("Only standalone recordings") };
    await expect(tool.execute({ path: "/clip.mp4" })).resolves.toMatchObject(unavailable);
    expect(runtime.readWorkspaceFile).not.toHaveBeenCalled();
    runtime.put("/clip.mp3", mp4);
    await expect(tool.execute({ path: "/clip.mp3" })).resolves.toMatchObject(unavailable);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("generate_speech", () => {
  it("queues one playable MP3 for prepare_response without a sandbox or inline media", async () => {
    const bytes = audioFixture("mp3");
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(bytes)));
    const tool = adapter("generate_speech");
    expect(tool.namespace).toBe("audio");
    const text = "[excited] Привет!";
    const result = await tool.execute("call", { text }, undefined);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://openrouter.ai/api/v1/audio/speech");
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      model: "fish-audio/s3-pro:free", input: text, response_format: "mp3", provider: { only: ["fish-audio"] },
    });
    expect(JSON.stringify(result)).not.toContain(bytes.toString("base64"));
    const [file] = input.outgoingFiles!.ready;
    expect(file).toMatchObject({ type: "audio", mimeType: "audio/mpeg", delivery: "voice", data: bytes });
    expect(result.details).toMatchObject({ attached: true, file_id: file!.fileId });
    expect(await createPrepareResponseTool(input).execute({})).toMatchObject({ completed: true, file_ids: [file!.fileId] });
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
