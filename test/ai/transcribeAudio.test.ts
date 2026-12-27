import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_TRANSCRIPTION_BYTES } from "../../src/files/limits.js";
import { SANDBOX_WORKSPACE } from "../../src/sandbox/paths.js";
import { createTranscribeAudioTool } from "../../src/ai/tools/transcribeAudio.js";
import { createLoadMessageTool } from "../../src/ai/tools/loadMessage.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import type { ToolBuildInput } from "../../src/ai/tools/types.js";
import { telegramFileSource } from "../../src/files/telegramSource.js";
import { audioFixture } from "../helpers/audio.js";
import { FileTooLargeError } from "../../src/files/limits.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";
import { testTools } from "../helpers/codexTools.js";
import type { TranscriptPage } from "../../src/audio/transcripts.js";

describe("transcribe_audio", () => {
  let db: AppDatabase;
  let input: ToolBuildInput;
  let fileId: string;
  let messageId: number;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    const config = loadTestConfig();
    db = createDatabase(config);
    await db.initialize();
    const repos = createRepos(db.db, db.search);
    const user = await repos.users.ensure({ tgId: 811, lang: "en" });
    const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
    const message = await repos.messages.insert({ threadId: thread.id, role: "user", kind: "file", content: {}, textPlain: "Transcribe this recording" });
    messageId = message.id;
    const file = await repos.files.insertFile({
      userId: user.tg_id, threadId: thread.id, messageId, type: "audio", mimeType: "audio/ogg",
      extractionStatus: "source_only", name: "recording.ogg", size: audioFixture().length, isInline: false,
    });
    fileId = file.id;
    await repos.files.rememberTelegramObservation(file.id, telegramFileSource({ fileId: "remote-file", fileUniqueId: "unique-audio" }), {
      direction: "inbound", mediaKind: "audio", telegramMessageId: 7,
      refs: [{ fileId: "remote-file", fileUniqueId: "unique-audio", size: audioFixture().length, primary: true }],
    });
    input = {
      config, db, repos, user, thread,
      resolveFile: vi.fn(async () => ({
        bytes: audioFixture(), size: audioFixture().length, contentSha256: "hash", mimeType: "audio/ogg",
        source: telegramFileSource({ fileId: "remote-file" }),
      })),
    };
    fetchMock = vi.fn().mockImplementation(async () => Response.json({ text: "Words from the recording." }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await db.destroy();
  });

  it("transcribes a scoped chat attachment without a sandbox", async () => {
    const result = await createTranscribeAudioTool(input).execute({ file_id: fileId });
    expect(result).toMatchObject({ text: "Words from the recording.", model: "microsoft/mai-transcribe-2.5" });
    expect(input.resolveFile).toHaveBeenCalledWith(expect.objectContaining({ id: fileId }), undefined);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).input_audio.format).toBe("mp3");
  });

  async function videoInput() {
    const video = await input.repos.files.insertFile({
      userId: input.user.tg_id, threadId: input.thread.id, messageId, type: "other", mimeType: "video/avi",
      extractionStatus: "source_only", name: "Пример 1.avi", size: 160 * 1024 * 1024, isInline: false,
    });
    await input.repos.files.rememberSource(video.id, {
      transport: "local", connectionKey: "default", remoteKey: video.id, locator: {},
    });
    const runtime = workspaceRuntime();
    const source = "/home/user/telegram-files/" + video.name;
    const materializeFiles = vi.fn(async () => ({
      directory: "/home/user/telegram-files", available: 1,
      files: [{ fileId: video.id, originalName: video.name, mimeType: video.mime_type, status: "available" as const, path: source }],
    }));
    input.commandRuntime = { ...runtime, materializeFiles };
    return { video, runtime, source, materializeFiles };
  }

  it("transcribes a large AVI by original ID, sending only its sandbox MP3 and saving pages on the source message", async () => {
    const { video, runtime, source } = await videoInput();
    const dir = await mkdtemp(path.join(tmpdir(), "speech-track-"));
    try {
      const avi = path.join(dir, video.name);
      const generated = Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=32x32",
        "-f", "lavfi", "-i", "sine=frequency=450", "-t", "1", "-c:v", "mpeg4", "-c:a", "libmp3lame", avi]);
      expect(generated.exitCode).toBe(0);
      const execute = runtime.execute.getMockImplementation()!;
      runtime.execute.mockImplementation(async request => {
        const base = await execute(request);
        if (request.command !== "ffmpeg") return base;
        const output = request.args.at(-1)!;
        expect(request.args).toContain(source);
        expect(output).toMatch(/^\/home\/user\/workspace\/\.speech-[\da-f-]+\.mp3$/);
        const target = path.join(dir, path.basename(output));
        const args = request.args.map(arg => arg === source ? avi : arg === output ? target : arg);
        const run = Bun.spawnSync(["ffmpeg", ...args]);
        expect(run.exitCode).toBe(0);
        runtime.put(output, await readFile(target));
        // Exercise the same cap on a short fixture. Buffered FFmpeg writes
        // can otherwise overshoot by more than the workspace read allowance.
        const capped = path.join(dir, "capped.mp3");
        expect(args[args.indexOf("-fs") + 1]).toBe(String(MAX_TRANSCRIPTION_BYTES + 1));
        args[args.indexOf("-fs") + 1] = "2049";
        args[args.length - 1] = capped;
        expect(Bun.spawnSync(["ffmpeg", ...args]).exitCode).toBe(0);
        const size = (await readFile(capped)).length;
        expect(size).toBeGreaterThan(2048);
        expect(size).toBeLessThan(2560);
        return { ...base, stderr: "recoverable frame error" };
      });
      fetchMock.mockResolvedValueOnce(Response.json({ text: "Transcript ".repeat(1000) }));
      const tool = createTranscribeAudioTool(input);
      const page = await tool.execute({ file_id: video.id, language: "ru" }) as TranscriptPage;
      expect(page).toMatchObject({ truncated: true, warning: expect.stringContaining("gaps") });
      const saved = await input.repos.audioTranscripts.get(page.transcript_id);
      expect(saved).toMatchObject({ source_file_id: video.id, source_message_id: messageId });
      expect(await tool.execute({ transcript_id: page.transcript_id, offset: page.next_offset! })).toMatchObject({ truncated: false });
      expect(input.resolveFile).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledOnce();
      const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
      expect(body).toMatchObject({ language: "ru", input_audio: { format: "mp3" } });
      expect(Buffer.from(body.input_audio.data, "base64").length).toBeLessThan(10_000);
      const [extract, cleanup] = runtime.execute.mock.calls;
      expect(extract![0].workingDir).toBe(SANDBOX_WORKSPACE);
      expect(cleanup![0]).toMatchObject({ command: "rm", args: ["-f", "--", extract![0].args.at(-1)] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["converted video.mp4", "oversized.wav"])("transcribes %s without attaching it or looking for a second upload", async name => {
    const runtime = workspaceRuntime();
    if (name.endsWith(".wav")) runtime.readWorkspaceFile.mockRejectedValueOnce(new FileTooLargeError());
    const execute = runtime.execute.getMockImplementation()!;
    runtime.execute.mockImplementation(async request => {
      if (request.command === "ffmpeg") {
        expect(request.args).toContain(SANDBOX_WORKSPACE + "/" + name);
        runtime.put(request.args.at(-1)!, audioFixture("mp3"));
      }
      return execute(request);
    });
    const tool = createTranscribeAudioTool({ ...input, commandRuntime: runtime });
    expect(await tool.execute({ path: "/" + name })).toMatchObject({ text: "Words from the recording." });
    expect(runtime.materializeFiles).not.toHaveBeenCalled();
    expect(input.resolveFile).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).input_audio.format).toBe("mp3");
    expect(runtime.execute.mock.calls.map(([r]) => r.command)).toEqual(["ffmpeg", "rm"]);
  });

  it("rejects foreign videos and unavailable transcription before materialization", async () => {
    const { video, materializeFiles } = await videoInput();
    const thread = await input.repos.threads.create({ userId: input.user.tg_id, topicId: 345, title: "Other" });
    expect(await createTranscribeAudioTool({ ...input, thread }).execute({ file_id: video.id }))
      .toEqual({ error: "File not found in this thread." });
    const config = loadTestConfig({ OPENROUTER_API_KEY: undefined });
    expect(await createTranscribeAudioTool({ ...input, config }).execute({ file_id: video.id }))
      .toMatchObject({ error: expect.stringContaining("unavailable") });
    expect(materializeFiles).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cleans up and requests workspace splitting instead of submitting a partial oversized track", async () => {
    const { video, runtime } = await videoInput();
    const execute = runtime.execute.getMockImplementation()!;
    runtime.execute.mockImplementation(async request => {
      if (request.command === "ffmpeg") runtime.put(request.args.at(-1)!, Buffer.alloc(MAX_TRANSCRIPTION_BYTES + 1));
      return execute(request);
    });
    expect(await createTranscribeAudioTool(input).execute({ file_id: video.id }))
      .toMatchObject({ error: expect.stringContaining("split the existing recording") });
    expect(runtime.execute.mock.calls.map(([r]) => r.command)).toEqual(["ffmpeg", "rm"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cleans up the extracted track on cancellation without starting transcription", async () => {
    const { video, runtime } = await videoInput();
    const controller = new AbortController();
    const execute = runtime.execute.getMockImplementation()!;
    runtime.execute.mockImplementationOnce(async request => {
      const result = await execute(request);
      controller.abort();
      return result;
    });
    await expect(createTranscribeAudioTool(input).execute({ file_id: video.id }, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(runtime.execute.mock.calls.map(([r]) => r.command)).toEqual(["ffmpeg", "rm"]);
    expect(runtime.readWorkspaceFile).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks for speaker labels and timestamps by default and lets the model turn them off", async () => {
    const tool = createTranscribeAudioTool(input);
    await tool.execute({ file_id: fileId });
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({
      response_format: "verbose_json", provider: { options: { azure: { diarization: { enabled: true } } } },
    });
    await tool.execute({ file_id: fileId, speaker_labels: false, timestamps: false });
    const plain = JSON.parse(fetchMock.mock.calls[1]![1].body);
    expect(plain).not.toHaveProperty("response_format");
    expect(plain).not.toHaveProperty("provider");
  });

  it("bounds long transcripts in both Codex content and tool details", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ text: "long recording ".repeat(80_000) }));
    const tool = testTools({ buildInput: () => input }).find((entry) => entry.name === "transcribe_audio")!;
    const result = await tool.execute("audio-call", { file_id: fileId }, undefined);
    expect(Buffer.byteLength(JSON.stringify(result.content))).toBeLessThan(10_000);
    expect(Buffer.byteLength(JSON.stringify(result.details))).toBeLessThan(10_000);
    expect(result.details).toMatchObject({ transcript_id: expect.any(String), next_offset: expect.any(Number), truncated: true });
  });

  it.each(["chat", "workspace"])("reads the complete saved %s transcript across Unicode pages with a fixed byte limit", async (source) => {
    const fullText = `${"你好 🎙️ Привет!\n".repeat(700)}Last words.`;
    fetchMock.mockResolvedValueOnce(Response.json({ text: fullText }));
    const runtime = workspaceRuntime();
    runtime.put("/recording.ogg", audioFixture());
    const first = await createTranscribeAudioTool({ ...input, commandRuntime: runtime }).execute(
      source === "chat" ? { file_id: fileId } : { path: "/recording.ogg" },
    ) as TranscriptPage;
    expect(first).toMatchObject({ next_offset: expect.any(Number), truncated: true });
    // A new repository and tool instance have no in-memory transcription cache or resolver.
    const reader = createTranscribeAudioTool({ ...input, repos: createRepos(db.db, db.search), resolveFile: undefined });
    const pages: string[] = [];
    let page = first;
    do {
      expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(8000);
      expect(page.text).toBe(fullText.slice(page.offset, page.next_offset ?? fullText.length));
      expect(page.text).not.toContain("�");
      pages.push(page.text);
      if (page.next_offset === null) break;
      page = await reader.execute({ transcript_id: page.transcript_id, offset: page.next_offset }) as TranscriptPage;
    } while (pages.length < 100);
    expect(pages.join("")).toBe(fullText);
    expect(page.truncated).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(runtime.readWorkspaceFile).toHaveBeenCalledTimes(source === "workspace" ? 1 : 0);
    expect(await reader.execute({ transcript_id: first.transcript_id, offset: fullText.length + 1 }))
      .toMatchObject({ error: expect.stringContaining("Invalid transcript offset") });
    expect(await reader.execute({ transcript_id: first.transcript_id, offset: fullText.indexOf("🎙") + 1 }))
      .toMatchObject({ error: expect.stringContaining("Invalid transcript offset") });
  });

  it("keeps transcript continuations within the user, file and message visibility scope", async () => {
    const later = await input.repos.messages.insert({ threadId: input.thread.id, role: "user", content: {}, textPlain: "Transcribe again" });
    fetchMock.mockResolvedValueOnce(Response.json({ text: "recording ".repeat(2000) }));
    const page = await createTranscribeAudioTool({ ...input, maxMessageId: later.id }).execute({ file_id: fileId }) as TranscriptPage;
    const args = { transcript_id: page.transcript_id, offset: page.next_offset! };
    const otherUser = await input.repos.users.ensure({ tgId: 812, lang: "en" });
    const otherThread = await input.repos.threads.create({ userId: input.user.tg_id, topicId: 432, title: "Other" });
    const beforeFork = await input.repos.threads.create({ userId: input.user.tg_id, topicId: 433, title: "Earlier", parentThreadId: input.thread.id, forkPointMessageId: messageId });
    const afterFork = await input.repos.threads.create({ userId: input.user.tg_id, topicId: 434, title: "Later", parentThreadId: input.thread.id, forkPointMessageId: later.id });
    for (const restricted of [
      { ...input, user: otherUser },
      { ...input, thread: otherThread },
      { ...input, maxMessageId: messageId },
      { ...input, thread: beforeFork },
      { ...input, currentScope: async () => ({ threadIds: [input.thread.id], messageIds: [later.id], messageScopes: [], fileIds: [] }) },
    ]) {
      expect(await createTranscribeAudioTool(restricted).execute(args)).toEqual({ error: "Transcript not found in this thread." });
    }
    expect(await createTranscribeAudioTool({ ...input, thread: afterFork }).execute(args)).toMatchObject({ text: expect.any(String) });
    await input.repos.files.deleteSourcesByIds((await input.repos.files.listSources(fileId)).map(source => source.id));
    expect(await createTranscribeAudioTool({ ...input, thread: afterFork }).execute(args)).toMatchObject({ text: expect.any(String) });
    expect(fetchMock).toHaveBeenCalledOnce();
    await input.repos.files.deleteFile(fileId);
    expect(await input.repos.audioTranscripts.get(page.transcript_id)).toBeUndefined();
  });

  it("refuses files from a different thread before resolving bytes", async () => {
    const other = await input.repos.threads.create({ userId: input.user.tg_id, topicId: 432, title: "Other" });
    const result = await createTranscribeAudioTool({ ...input, thread: other }).execute({ file_id: fileId });
    expect(result).toEqual({ error: "File not found in this thread." });
    expect(input.resolveFile).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("respects the current turn's file visibility limit", async () => {
    const result = await createTranscribeAudioTool({
      ...input, currentScope: async () => ({ threadIds: [input.thread.id], messageIds: [], fileIds: [], messageScopes: [] }),
    }).execute({ file_id: fileId });
    expect(result).toEqual({ error: "File not found in this thread." });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads workspace audio with a bounded size and passes cancellation through", async () => {
    const runtime = workspaceRuntime();
    runtime.put("/memo.m4a", audioFixture("m4a"));
    const controller = new AbortController();
    const result = await createTranscribeAudioTool({ ...input, commandRuntime: runtime }).execute({ path: "/memo.m4a", language: "en" }, controller.signal);
    expect(result).toMatchObject({ text: "Words from the recording." });
    expect(runtime.readWorkspaceFile).toHaveBeenCalledWith(expect.objectContaining({
      userId: input.user.tg_id, threadId: input.thread.id, virtualPath: "/memo.m4a", maxBytes: 20 * 1024 * 1024, signal: controller.signal,
    }));
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({ input_audio: { format: "mp3" }, language: "en" });
  });

  it("validates source selection and language hints", () => {
    const schema = createTranscribeAudioTool(input).inputSchema;
    const transcript_id = "4980aa81-1d42-47d2-bfd9-40d96522260b";
    for (const value of [
      {}, { file_id: fileId, path: "/audio.wav" }, { path: "relative.wav" }, { file_id: fileId, language: "English" },
      { transcript_id, file_id: fileId }, { transcript_id, path: "/audio.wav" }, { transcript_id, language: "en" },
      { transcript_id, format: "ogg" }, { transcript_id, offset: -1 }, { transcript_id, offset: 1.5 },
      { file_id: fileId, offset: 0 }, { transcript_id: "invalid" },
      { transcript_id, speaker_labels: false }, { transcript_id, timestamps: true }, { file_id: fileId, timestamps: "yes" },
    ]) {
      expect(schema.safeParse(value).success).toBe(false);
    }
    expect(schema.safeParse({ path: "/recording", format: "ogg" }).success).toBe(true);
    expect(schema.safeParse({ file_id: fileId, speaker_labels: false, timestamps: false }).success).toBe(true);
    expect(schema.safeParse({ transcript_id, offset: 8000 }).success).toBe(true);
  });

  it.each([
    { path: "/notes.txt", format: "wav" as const },
    { path: "/pretend.wav" },
  ])("does not upload non-audio workspace content with %j", async (args) => {
    const runtime = workspaceRuntime();
    runtime.put(args.path, Buffer.from("harmless non-audio content"));
    const tool = createTranscribeAudioTool({ ...input, commandRuntime: runtime });
    expect(await tool.execute(tool.inputSchema.parse(args))).toMatchObject({ error: expect.stringContaining("supported audio format") });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects non-audio chat bytes even with an audio MIME type and format override", async () => {
    const resolved = await input.resolveFile!((await input.repos.files.get(fileId))!);
    input.resolveFile = vi.fn(async () => ({ ...resolved, bytes: Buffer.from("harmless non-audio content") }));
    expect(await createTranscribeAudioTool(input).execute({ file_id: fileId, format: "ogg" })).toMatchObject({ error: expect.stringContaining("supported audio format") });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts an extensionless recording when the format hint matches its bytes", async () => {
    const runtime = workspaceRuntime();
    runtime.put("/recording", audioFixture());
    expect(await createTranscribeAudioTool({ ...input, commandRuntime: runtime }).execute({ path: "/recording", format: "ogg" })).toMatchObject({ text: "Words from the recording." });
  });

  it("returns actionable errors and propagates cancellation", async () => {
    fetchMock.mockResolvedValue(new Response("", { status: 503, headers: { "Retry-After": "0" } }));
    expect(await createTranscribeAudioTool(input).execute({ file_id: fileId })).toEqual({ error: "Error: OpenRouter transcription failed: HTTP 503" });
    await expect(createTranscribeAudioTool(input).execute({ file_id: fileId }, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  });

  it("loads audio metadata without fetching bytes and recommends direct listening", async () => {
    const result = await createLoadMessageTool(input).execute({ message_id: messageId, file_ids: [fileId] });
    expect(result).toMatchObject({ files: [expect.objectContaining({ file_id: fileId, recommended_tool: "inspect_media" })] });
    expect(input.resolveFile).not.toHaveBeenCalled();
  });
});
