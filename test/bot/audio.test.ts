import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGrammyEmulator, type GrammyEmulator } from "../helpers/grammy-emulate.js";
import { audioFixture } from "../helpers/audio.js";
import { deferred } from "../helpers/async.js";
import { TG_DOWNLOAD_MAX_BYTES } from "../../src/files/limits.js";
import { createTranscribeAudioTool } from "../../src/ai/tools/transcribeAudio.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { sql } from "drizzle-orm";
import { telegramFileSource } from "../../src/files/telegramSource.js";

describe("Telegram audio prompts", () => {
  let env: GrammyEmulator;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    env = await createGrammyEmulator();
    fetchMock = vi.fn().mockImplementation(async () => Response.json({ text: "Help me plan tomorrow." }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await env.dispose();
  });

  async function processUpdate(update: ReturnType<typeof voiceUpdate>) {
    return (await env.bot.processUpdatesConcurrently([update]))[0]!;
  }

  function voiceUpdate(options: { caption?: string; fileSize?: number; content?: Buffer } = {}) {
    const voice = env.bot.server.fileState.storeVoice(4, {
      mimeType: "audio/ogg", content: options.content ?? audioFixture(), fileSize: options.fileSize,
    });
    return env.bot.server.updateFactory.createVoiceMessage(env.user, env.chat, voice, { caption: options.caption });
  }

  async function expectNoAudioRecords() {
    expect(await env.db.db.query(sql`select id from files`)).toEqual([]);
    expect(await env.db.db.query(sql`select id from file_sources`)).toEqual([]);
    expect(await env.db.db.query(sql`select id from telegram_file_refs`)).toEqual([]);
    expect(await env.db.db.query(sql`select id from audio_transcripts`)).toEqual([]);
  }

  it("allows retrying an update whose transcription failed", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ text: " " }));
    const update = voiceUpdate();
    await processUpdate(update);
    await processUpdate(update);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    expect(await env.repos.turnRuns.listForThread(thread.id)).toHaveLength(1);
  });

  it("bounds long audio prompts and makes the remaining transcript readable without another request", async () => {
    const fullText = "long recording ".repeat(80_000).trim();
    fetchMock.mockResolvedValueOnce(Response.json({ text: fullText }));
    await processUpdate(voiceUpdate());
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [message] = await env.repos.messages.listThread(thread.id);
    expect(Buffer.byteLength(message!.text_plain!)).toBeLessThan(10_000);
    expect(message!.text_plain).toContain("transcript_id");
    expect(message!.text_plain).not.toContain("Audio message transcribed above");
    const continuation = JSON.parse(message!.text_plain!.match(/transcribe_audio\((\{[^\n]+\})\)/)![1]!);
    const tool = createTranscribeAudioTool({
      config: env.config, db: env.db, repos: env.repos,
      user: (await env.repos.users.get(env.user.id))!, thread, maxMessageId: message!.id,
    });
    const page = await tool.execute(tool.inputSchema.parse(continuation));
    expect(page).toMatchObject({ text: fullText.slice(continuation.offset, continuation.offset + 8000) });
    expect(fetchMock).toHaveBeenCalledOnce();
    // Earlier turns cannot read this transcript.
    const earlier = createTranscribeAudioTool({
      config: env.config, db: env.db, repos: env.repos,
      user: (await env.repos.users.get(env.user.id))!, thread, maxMessageId: message!.id - 1,
    });
    expect(await earlier.execute(earlier.inputSchema.parse(continuation)))
      .toEqual({ error: "Transcript not found in this thread." });
  });

  it("binds a saved transcript to its accepted update even when its source file was already visible", async () => {
    const update = voiceUpdate();
    await processUpdate(update);
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [earlierMessage] = await env.repos.messages.listThread(thread.id);
    fetchMock.mockResolvedValueOnce(Response.json({ text: "new transcript ".repeat(1000) }));
    await processUpdate(env.bot.server.updateFactory.createVoiceMessage(env.user, env.chat, update.message!.voice!));
    const messages = await env.repos.messages.listThread(thread.id);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(messages[2]!.text_plain).toContain("new transcript");
    const [saved] = await env.db.db.query<{ id: string }>(sql`select id from audio_transcripts`);
    expect(await env.repos.files.listForThreads([thread.id])).toHaveLength(1);
    expect(await env.repos.audioTranscripts.get(saved!.id)).toMatchObject({ visible_message_id: messages[2]!.id });
    const tool = createTranscribeAudioTool({
      config: env.config, db: env.db, repos: env.repos,
      user: (await env.repos.users.get(env.user.id))!, thread, maxMessageId: earlierMessage!.id,
    });
    expect(await tool.execute({ transcript_id: saved!.id })).toEqual({ error: "Transcript not found in this thread." });
  });

  it("stores a voice prompt once on redelivery and keeps its source available to the tool", async () => {
    const update = voiceUpdate();
    const download = vi.spyOn(env.services.fileResolver, "resolveSource");
    const res = await processUpdate(update);
    expect(JSON.stringify(res.getLastApiCall("sendRichMessage")?.payload)).toContain("Echo: Help me plan tomorrow.");
    expect(JSON.stringify(env.bot.getApiCalls())).not.toContain("Downloading");
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const messages = await env.repos.messages.listThread(thread.id);
    expect(messages.map((row) => row.role)).toEqual(["user", "assistant"]);
    expect(JSON.parse(messages[0]!.content_json).text).toContain("Help me plan tomorrow.");
    const files = await env.repos.files.listForThreads([thread.id]);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ type: "audio", extraction_status: "source_only" });
    expect(await env.repos.files.listTelegramFileRefs([files[0]!.id])).toEqual([
      expect.objectContaining({ media_kind: "voice", telegram_file_id: update.message!.voice!.file_id, telegram_message_id: update.message!.message_id }),
    ]);
    const apiCalls = env.bot.getApiCalls().length;
    await processUpdate(update);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(download).toHaveBeenCalledOnce();
    expect(env.bot.getApiCalls()).toHaveLength(apiCalls);
    expect(await env.repos.messages.listThread(thread.id)).toEqual(messages);
    expect(await env.repos.turnRuns.listForThread(thread.id)).toHaveLength(1);
    const user = (await env.repos.users.get(env.user.id))!;
    const result = await createTranscribeAudioTool({
      config: env.config, db: env.db, repos: env.repos, user, thread,
      resolveFile: (file, signal) => env.services.fileResolver.resolveFile(file, signal),
    }).execute({ file_id: files[0]!.id });
    expect(result).toMatchObject({ text: "Help me plan tomorrow." });
  });

  it("retains non-speech audio for native listening without automatically requesting analysis", async () => {
    const audio = env.bot.server.fileState.storeAudio(4, {
      fileName: "music.mp3", mimeType: "audio/mpeg", content: audioFixture("mp3"),
    });
    await processUpdate(env.bot.server.updateFactory.createAudioMessage(env.user, env.chat, audio, { caption: "What instrument is this?" }));
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [message] = await env.repos.messages.listThread(thread.id);
    expect(message!.text_plain).toContain("What instrument is this?");
    expect(await env.repos.files.listForMessage(message!.id)).toMatchObject([{ type: "audio", extraction_status: "source_only" }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retains a captioned voice prompt when the recording contains no speech", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ text: "" }));
    await processUpdate(voiceUpdate({ caption: "Identify this sound" }));
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [message] = await env.repos.messages.listThread(thread.id);
    expect(message!.text_plain).toContain("Identify this sound");
    expect(message!.text_plain).toContain("transcribe_audio");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("preserves an audio message's caption and detected format without transcribing", async () => {
    const audio = env.bot.server.fileState.storeAudio(4, {
      fileName: "memo.m4a", mimeType: "audio/mp4", content: audioFixture("m4a"),
    });
    await processUpdate(env.bot.server.updateFactory.createAudioMessage(env.user, env.chat, audio, { caption: "Reply in Russian" }));
    expect(fetchMock).not.toHaveBeenCalled();
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [message] = await env.repos.messages.listThread(thread.id);
    expect(message!.text_plain).toContain("Reply in Russian\n\n[[chat-file:");
    expect(message!.text_plain).toContain("transcribe_audio");
    const [file] = await env.repos.files.listForThreads([thread.id]);
    expect(file).toMatchObject({ name: "memo.m4a", type: "audio", mime_type: "audio/mp4" });
    expect(await env.repos.files.listTelegramFileRefs([file!.id])).toEqual([expect.objectContaining({ media_kind: "audio" })]);
  });

  it.each(["wav", "webm"] as const)("detects %s audio without metadata and keeps it usable by the tool", async (format) => {
    const audio = env.bot.server.fileState.storeAudio(4, { content: audioFixture(format) });
    const update = env.bot.server.updateFactory.createAudioMessage(env.user, env.chat, audio, { caption: "Use this recording" });
    delete update.message!.audio!.file_name;
    delete update.message!.audio!.mime_type;
    const res = await processUpdate(update);
    expect(JSON.stringify(res.getLastApiCall("sendRichMessage")?.payload)).toContain("Use this recording");
    expect(fetchMock).not.toHaveBeenCalled();
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [message] = await env.repos.messages.listThread(thread.id);
    expect(message!.text_plain).toContain("Use this recording\n\n[[chat-file:");
    const [file] = await env.repos.files.listForThreads([thread.id]);
    expect(file!.name).toBe(`${audio.file_unique_id}.${format}`);
    const result = await createTranscribeAudioTool({
      config: env.config, db: env.db, repos: env.repos,
      user: (await env.repos.users.get(env.user.id))!, thread,
      resolveFile: (stored, signal) => env.services.fileResolver.resolveFile(stored, signal),
    }).execute({ file_id: file!.id });
    expect(result).toMatchObject({ text: "Help me plan tomorrow." });
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).input_audio.format).toBe(format);
  });

  it("rejects non-audio bytes even when audio metadata is absent", async () => {
    const audio = env.bot.server.fileState.storeAudio(4, { content: Buffer.from("not an audio file") });
    const update = env.bot.server.updateFactory.createAudioMessage(env.user, env.chat, audio);
    delete update.message!.audio!.file_name;
    delete update.message!.audio!.mime_type;
    const res = await processUpdate(update);
    const surface = JSON.stringify([...res.messages, ...res.editedMessages]);
    expect(surface).toContain("This file type is not supported");
    expect(surface).not.toContain("could not download");
    expect(fetchMock).not.toHaveBeenCalled();
    await expectNoAudioRecords();
  });

  it("stores the downloaded audio size when Telegram underreports it", async () => {
    await processUpdate(voiceUpdate({ fileSize: 1 }));
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [file] = await env.repos.files.listForThreads([thread.id]);
    expect(file!.size).toBe(audioFixture().length);
  });

  it("keeps audio sent as a document available for requested transcription", async () => {
    await env.bot.sendDocument(env.user, env.chat, {
      fileName: "interview.mp3", mimeType: "audio/mpeg", content: Buffer.from("recording"),
    }, { caption: "Summarize the interview" });
    expect(fetchMock).not.toHaveBeenCalled();
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [message] = await env.repos.messages.listThread(thread.id);
    expect(message!.text_plain).toContain("Summarize the interview");
    expect(message!.text_plain).toContain("transcribe_audio");
    expect(await env.repos.files.listForThreads([thread.id])).toEqual([expect.objectContaining({ type: "audio", extraction_status: "source_only" })]);
  });

  it("recovers a rate-limited voice prompt without asking the user to resend", async () => {
    fetchMock.mockResolvedValueOnce(new Response("provider returned 429", { status: 429, headers: { "Retry-After": "0.01" } }));
    const res = await processUpdate(voiceUpdate());
    const surface = JSON.stringify([...res.messages, ...res.editedMessages]);
    expect(JSON.stringify(res.getLastApiCall("sendRichMessage")?.payload)).toContain("Echo: Help me plan tomorrow.");
    expect(surface).not.toContain("could not transcribe");
    expect(surface).not.toContain("Audio transcribed.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body).model).toBe("microsoft/mai-transcribe-2");
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    expect(await env.repos.messages.listThread(thread.id)).toHaveLength(2);
    expect(await env.repos.files.listForThreads([thread.id])).toHaveLength(1);
  });

  it("explains persistent provider rate limits and leaves no audio records", async () => {
    fetchMock.mockImplementation(async () => new Response("private provider diagnostics", { status: 429, headers: { "Retry-After": "0.01" } }));
    const res = await processUpdate(voiceUpdate());
    const surface = JSON.stringify([...res.messages, ...res.editedMessages]);
    expect(surface).toContain("Audio transcription is temporarily rate-limited");
    expect(surface).not.toContain("private provider diagnostics");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    expect(await env.repos.messages.listThread(thread.id)).toHaveLength(0);
    expect(env.services.routerState.activeFileJobs.size).toBe(0);
    await expectNoAudioRecords();
  });

  it("lets /stop cancel a retry wait and accepts the next voice message", async () => {
    const started = deferred<void>();
    fetchMock.mockImplementationOnce(async () => {
      started.resolve();
      return new Response("rate limited", { status: 429, headers: { "Retry-After": "60" } });
    });
    const pending = processUpdate(voiceUpdate());
    await started.promise;
    await env.bot.sendCommand(env.user, env.chat, "/stop");
    const res = await pending;
    expect(JSON.stringify([...res.messages, ...res.editedMessages])).toContain("File processing cancelled");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(env.services.routerState.activeFileJobs.size).toBe(0);
    await expectNoAudioRecords();
    await processUpdate(voiceUpdate());
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    expect(await env.repos.messages.listThread(thread.id)).toHaveLength(2);
  });

  it.each(["provider", "no speech"])("leaves no turn or audio records after %s failure", async (failure) => {
    fetchMock.mockResolvedValue(failure === "provider"
      ? new Response("unavailable", { status: 503, headers: { "Retry-After": "0" } })
      : Response.json({ text: "  " }));
    const res = await processUpdate(voiceUpdate());
    const surface = JSON.stringify([...res.messages, ...res.editedMessages]);
    expect(surface).toContain(failure === "provider" ? "could not transcribe" : "could not recognize any speech");
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    expect(await env.repos.messages.listThread(thread.id)).toHaveLength(0);
    expect(env.services.routerState.activeFileJobs.size).toBe(0);
    await expectNoAudioRecords();
  });

  it.each(["metadata", "download", "missing metadata"])("rejects oversized audio from %s before transcription", async (source) => {
    const update = voiceUpdate(source === "metadata"
      ? { fileSize: TG_DOWNLOAD_MAX_BYTES + 1 }
      : { fileSize: 1, content: Buffer.alloc(TG_DOWNLOAD_MAX_BYTES + 1) });
    if (source === "missing metadata") delete update.message!.voice!.file_size;
    const res = await processUpdate(update);
    const surface = JSON.stringify([...res.messages, ...res.editedMessages]);
    expect(surface).toContain("This file is too large");
    expect(surface).not.toContain("could not transcribe");
    expect(fetchMock).not.toHaveBeenCalled();
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    expect(await env.repos.messages.listThread(thread.id)).toHaveLength(0);
    await expectNoAudioRecords();
  });

  it.each(["transcription", "registration"])("lets /stop cancel audio %s and accepts the next voice message", async (stage) => {
    const started = deferred<void>();
    const release = deferred<void>();
    if (stage === "transcription") {
      fetchMock.mockImplementationOnce((_url, options: RequestInit) => new Promise((_resolve, reject) => {
        options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
        started.resolve();
      }));
    } else {
      vi.spyOn(env.repos.files, "findBySource").mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return undefined;
      });
    }
    const pending = processUpdate(voiceUpdate());
    await started.promise;
    await env.bot.sendCommand(env.user, env.chat, "/stop");
    release.resolve();
    await pending;
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    expect(await env.repos.messages.listThread(thread.id)).toHaveLength(0);
    expect(env.services.routerState.activeFileJobs.size).toBe(0);
    await expectNoAudioRecords();
    await processUpdate(voiceUpdate());
    expect(await env.repos.messages.listThread(thread.id)).toHaveLength(2);
  });

  it("leaves no audio records when downloading fails", async () => {
    vi.spyOn(env.services.fileResolver, "resolveSource").mockRejectedValueOnce(new Error("Download failed"));
    const res = await processUpdate(voiceUpdate());
    const surface = JSON.stringify([...res.messages, ...res.editedMessages]);
    expect(surface).toContain("could not download this audio");
    expect(surface).not.toContain("could not transcribe");
    expect(fetchMock).not.toHaveBeenCalled();
    await expectNoAudioRecords();
  });

  it("leaves no audio records when /stop cancels downloading", async () => {
    const started = deferred<void>();
    vi.spyOn(env.services.fileResolver, "resolveSource").mockImplementationOnce((_source, signal) => new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      started.resolve();
    }));
    const pending = processUpdate(voiceUpdate());
    await started.promise;
    await env.bot.sendCommand(env.user, env.chat, "/stop");
    await pending;
    expect(fetchMock).not.toHaveBeenCalled();
    await expectNoAudioRecords();
  });

  it("does not register malformed audio before rejecting it", async () => {
    await processUpdate(voiceUpdate({ content: Buffer.from("harmless text with an audio MIME type") }));
    expect(fetchMock).not.toHaveBeenCalled();
    await expectNoAudioRecords();
  });

  it("preserves an attached cached file and its observations when retranscription fails", async () => {
    const original = voiceUpdate();
    await processUpdate(original);
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [file] = await env.repos.files.listForThreads([thread.id]);
    const sources = await env.repos.files.listSources(file!.id);
    const refs = await env.repos.files.listTelegramFileRefs([file!.id]);
    fetchMock.mockImplementation(async () => new Response("unavailable", { status: 503, headers: { "Retry-After": "0" } }));
    const resend = env.bot.server.updateFactory.createVoiceMessage(env.user, env.chat, original.message!.voice!);
    await processUpdate(resend);
    expect(await env.repos.files.get(file!.id)).toEqual(file);
    expect(await env.repos.files.listSources(file!.id)).toEqual(sources);
    expect(await env.repos.files.listTelegramFileRefs([file!.id])).toEqual(refs);
    expect(await env.repos.files.listForMessage(file!.message_id!)).toHaveLength(1);
    expect(await env.repos.messages.listThread(thread.id)).toHaveLength(2);
  });

  it("preserves a concurrent successful upload of the same audio when another transcription fails", async () => {
    const failedRequest = deferred<Response>();
    const started = deferred<void>();
    fetchMock.mockImplementationOnce(() => {
      started.resolve();
      return failedRequest.promise;
    });
    const original = voiceUpdate();
    const first = processUpdate(original);
    await started.promise;
    const other = env.bot.createUser({ id: 1002, first_name: "Bob", language_code: "en" });
    const otherChat = env.bot.createChat({ id: other.id, type: "private", first_name: "Bob" });
    await env.services.access.allow(other.id);
    await env.repos.users.ensure({ tgId: other.id, firstName: other.first_name });
    await processUpdate(env.bot.server.updateFactory.createVoiceMessage(other, otherChat, original.message!.voice!));
    const source = telegramFileSource({ fileId: original.message!.voice!.file_id, fileUniqueId: original.message!.voice!.file_unique_id });
    const shared = await env.repos.files.findBySource(source);
    failedRequest.resolve(new Response("invalid request", { status: 400 }));
    await first;
    expect(shared).toMatchObject({ message_id: expect.any(Number) });
    expect(await env.repos.files.findBySource(source)).toEqual(shared);
    expect(await env.repos.files.listForMessage(shared!.message_id!)).toHaveLength(1);
    expect(await env.db.db.query(sql`select id from files`)).toHaveLength(1);
  });

  it("batches an audio album into one prompt with the original tracks and caption", async () => {
    const updates = [1, 2].map((n) => {
      const content = Buffer.concat([audioFixture("mp3"), Buffer.from(`part ${n}`)]);
      const audio = env.bot.server.fileState.storeAudio(4, { fileName: `part-${n}.mp3`, content });
      const update = env.bot.server.updateFactory.createAudioMessage(env.user, env.chat, audio, { caption: n === 1 ? "Use both parts" : undefined });
      update.message!.media_group_id = "audio-album";
      return update;
    });
    await env.bot.processUpdatesConcurrently(updates);
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    await vi.waitFor(async () => expect(await env.repos.messages.listThread(thread.id)).toHaveLength(2));
    const [message] = await env.repos.messages.listThread(thread.id);
    expect(message!.text_plain).toContain("Use both parts");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(message!.text_plain).toContain("part-1.mp3");
    expect(message!.text_plain).toContain("part-2.mp3");
    expect(await env.repos.files.listForMessage(message!.id)).toHaveLength(2);
    const browser = new ConversationRepository(env.db.db, env.repos);
    const history = await browser.history(thread.id);
    expect(history.messages[0]?.text).toBe("Use both parts");
    expect(history.messages[0]?.attachments.every(file => !file.transcription)).toBe(true);
  });
});
