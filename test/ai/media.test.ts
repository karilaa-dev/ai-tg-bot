import { mkdtemp, readFile, rm } from "node:fs/promises";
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
  function audioRuntime() {
    const runtime = workspaceRuntime();
    const run = runtime.execute.getMockImplementation()!;
    runtime.execute.mockImplementation(async request => {
      if (request.command === "ffmpeg") runtime.put(request.args.at(-1)!, audioFixture("mp3"));
      return run(request);
    });
    return runtime;
  }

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
    const runtime = audioRuntime();
    input.commandRuntime = runtime;
    runtime.put("/sound.webm", bytes);
    runtime.put("/movie.webm", video);
    const tool = createInspectMediaTool(input);
    await expect(tool.execute({ path: "/sound.webm" })).resolves.toMatchObject({ mediaType: "audio/webm" });
    expect(runtime.execute).not.toHaveBeenCalled();
    await expect(tool.execute({ path: "/movie.webm" })).resolves.toMatchObject({ mediaType: "audio/mpeg" });
    expect(runtime.execute.mock.calls[0]![0].args).toContain("/home/user/workspace/movie.webm");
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

  it("listens to an uploaded video without a transcription service or a native connector", async () => {
    const video = await input.repos.files.insertFile({
      userId: input.user.tg_id, threadId: input.thread.id, messageId: (await input.repos.files.get(fileId))!.message_id!,
      type: "other", mimeType: "video/mp4", extractionStatus: "source_only", name: "movie.mp4", size: mp4.length, isInline: false,
    });
    await input.repos.files.rememberTelegramObservation(video.id, telegramFileSource({ fileId: "test-video" }), {
      direction: "inbound", mediaKind: "document", telegramMessageId: 7, refs: [{ fileId: "test-video", primary: true }],
    });
    const runtime = audioRuntime();
    const original = "/home/user/telegram-files/movie.mp4";
    input.commandRuntime = { ...runtime, materializeFiles: async () => ({
      directory: "/home/user/telegram-files", available: 1, files: [{
        fileId: video.id, originalName: video.name, mimeType: video.mime_type, status: "available", path: original,
      }],
    }) };
    input.config.OPENROUTER_API_KEY = undefined;
    const result = await adapter("inspect_media").execute("listen", { file_id: video.id });
    expect(result.content).toMatchObject([{ type: "inputAudio", audioUrl: expect.stringContaining("data:audio/mpeg;base64,") }]);
    expect(result.details).toEqual({ mediaType: "audio/mpeg" });
    expect(runtime.execute.mock.calls[0]![0].args).toContain(original);
    expect(input.resolveFile).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["/converted.mp4", "/mislabelled.mp3", "/unknown"])("extracts a real workspace soundtrack from %s", async name => {
    const runtime = workspaceRuntime();
    const dir = input.config.FILE_STORAGE_PATH;
    const source = path.join(dir, "clip.mp4");
    const target = path.join(dir, "output.mp3");
    const make = Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=32x32",
      "-f", "lavfi", "-i", "sine=frequency=450", "-t", "1", "-c:v", "mpeg4", "-c:a", "aac", source]);
    expect(make.exitCode).toBe(0);
    runtime.put(name, await readFile(source));
    const base = runtime.execute.getMockImplementation()!;
    runtime.execute.mockImplementation(async request => {
      if (request.command === "ffmpeg") {
        const output = request.args.at(-1)!;
        const inputPath = "/home/user/workspace" + name;
        expect(request.args).toContain(inputPath);
        const args = request.args.map(arg => arg === inputPath ? source : arg === output ? target : arg);
        expect(Bun.spawnSync(["ffmpeg", ...args]).exitCode).toBe(0);
        runtime.put(output, await readFile(target));
      }
      return base(request);
    });
    input.commandRuntime = runtime;
    await expect(createInspectMediaTool(input).execute({ path: name })).resolves.toMatchObject({ mediaType: "audio/mpeg" });
    expect(runtime.execute.mock.calls.map(([request]) => request.command)).toEqual(["ffmpeg", "rm"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("generate_speech", () => {
  it.each(["cloud", "computer"])("searches Fish without credentials on %s while synthesis stays unavailable", async target => {
    if (target === "computer") {
      input.device = { deviceId: crypto.randomUUID(), name: "PC", platform: "linux", folder: "/project", mode: "auto" };
    }
    const id = "933563129e564b19a115bedd57b7406a";
    const voice = {
      _id: id, title: "Sarah", languages: ["en"], tags: ["soft", "warm"], description: "Gentle narrator",
      type: "tts", visibility: "public", state: "trained", author: { nickname: "Fish Official" },
      samples: [{ text: "excluded sample", audio: "https://example.com/unknown" }],
    };
    input.config.OPENROUTER_API_KEY = undefined;
    fetchMock.mockResolvedValueOnce(Response.json({
      items: [voice, { ...voice, visibility: "private" }, { ...voice, dmca_taken_down: true },
        { ...voice, _id: "../bad" }, { ...voice, state: "training" }, null],
      has_more: true,
    }));
    const tool = adapter("generate_speech");
    const result = await tool.execute("search", {
      search_voices: { query: " Sarah & friends ", language: "EN", tags: ["warm", "soft"], page: 2 },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, opts] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://api.fish.audio/model?page_size=10&page_number=2&title=Sarah+%26+friends&language=en&tag=warm&tag=soft");
    expect(opts.headers).toBeUndefined();
    expect(opts.body).toBeUndefined();
    expect(result.details).toEqual({ page: 2, has_more: true, voices: [{
      voice_id: id, title: "Sarah", languages: ["en"], tags: ["soft", "warm"], description: "Gentle narrator",
      author: "Fish Official", url: `https://fish.audio/m/${id}/`,
    }] });
    expect(JSON.stringify(result.content)).not.toMatch(/excluded sample|example.com/);
    expect(await tool.execute("speak", { text: "Private script", voice: id })).toMatchObject({
      isError: true, details: { error: "Speech synthesis is unavailable." },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(input.outgoingFiles!.ready).toHaveLength(0);
  });

  it("keeps ordinary thread queries and mixed arguments out of the paired voice search fallback", async () => {
    input.device = { deviceId: crypto.randomUUID(), name: "PC", platform: "linux", folder: "/project", mode: "auto" };
    input.thread = { ...input.thread, codex_thread_id: crypto.randomUUID() };
    const search = adapter("search_thread");
    const search_voices = { query: "narrator" };
    expect(await search.execute("chat", { query: "private notes" })).toMatchObject({ details: { results: expect.any(Array) } });
    expect(await search.execute("mixed", { query: "private notes", search_voices })).toMatchObject({ details: { results: expect.any(Array) } });
    expect(await search.execute("script", { text: "private script", search_voices })).toMatchObject({ isError: true });
    expect(await search.execute("invalid", { search_voices: { text: "private script" } })).toMatchObject({ isError: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(input.outgoingFiles!.ready).toHaveLength(0);
  });

  it("separates catalog search from synthesis and handles cancellation and bad responses", async () => {
    const tool = createGenerateSpeechTool(input);
    for (const args of [{}, { text: "private script", search_voices: {} }, { delivery: "voice", search_voices: {} },
      { search_voices: { language: "English" } }, { search_voices: { page: -1 } }, { search_voices: { self: true } }]) {
      expect(tool.inputSchema.safeParse(args).success).toBe(false);
    }
    const args = { search_voices: { language: "uk" } };
    await expect(tool.execute(args, AbortSignal.abort(new Error("cancel search")))).rejects.toThrow("cancel search");
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(Response.json({ items: [], has_more: false }))
      .mockResolvedValueOnce(new Response("private", { status: 429 }))
      .mockResolvedValueOnce(new Response("private"))
      .mockResolvedValueOnce(Response.json({ items: [], data: "x".repeat(1024 * 1024) }));
    await expect(tool.execute(args)).resolves.toEqual({ voices: [], page: 1, has_more: false });
    for (let i = 0; i < 3; i++) {
      await expect(tool.execute(args)).resolves.toMatchObject({ error: expect.not.stringContaining("private") });
    }
    expect(input.outgoingFiles!.ready).toHaveLength(0);
  });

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
