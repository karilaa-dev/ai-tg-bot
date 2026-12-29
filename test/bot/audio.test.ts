import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGrammyEmulator, type GrammyEmulator } from "../helpers/grammy-emulate.js";
import { audioFixture } from "../helpers/audio.js";
import { deferred } from "../helpers/async.js";
import { TG_DOWNLOAD_MAX_BYTES } from "../../src/files/limits.js";
import { createTranscribeAudioTool } from "../../src/ai/tools/transcribeAudio.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { sql } from "drizzle-orm";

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

  it("does not require an OpenRouter credential to accept speech", async () => {
    env.config.OPENROUTER_API_KEY = undefined;
    await processUpdate(voiceUpdate());
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [message] = await env.repos.messages.listThread(thread.id);
    expect(message?.text_plain).toContain("Voice message from the user");
    expect(await env.db.db.query(sql`select id from audio_transcripts`)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stores a voice prompt once on redelivery and keeps its source available to the tool", async () => {
    const update = voiceUpdate();
    const download = vi.spyOn(env.services.fileResolver, "resolveSource");
    const res = await processUpdate(update);
    expect(JSON.stringify(res.getLastApiCall("sendRichMessage")?.payload)).toContain("Help me plan tomorrow.");
    expect(JSON.stringify(env.bot.getApiCalls())).not.toContain("Downloading");
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const messages = await env.repos.messages.listThread(thread.id);
    expect(messages.map((row) => row.role)).toEqual(["user", "assistant"]);
    expect(messages[0]!.text_plain).toContain("Help me plan tomorrow.");
    const browser = new ConversationRepository(env.db.db, env.repos);
    const history = await browser.history(thread.id);
    expect(history.messages[0]?.attachments[0]).toMatchObject({ telegramVoice: true, transcription: "Help me plan tomorrow." });
    const files = await env.repos.files.listForThreads([thread.id]);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ type: "audio", extraction_status: "source_only" });
    expect(await env.repos.files.listTelegramFileRefs([files[0]!.id])).toEqual([
      expect.objectContaining({ media_kind: "voice", telegram_file_id: update.message!.voice!.file_id, telegram_message_id: update.message!.message_id }),
    ]);
    const apiCalls = env.bot.getApiCalls().length;
    await processUpdate(update);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, request] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(JSON.parse(request.body)).toMatchObject({ model: "microsoft/mai-transcribe-2.5", input_audio: { format: "mp3" } });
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

  it("distinguishes a voice note from the same bytes uploaded as a track, including legacy history", async () => {
    await processUpdate(voiceUpdate());
    const audio = env.bot.server.fileState.storeAudio(4, {
      fileName: "voice.ogg", mimeType: "audio/ogg", content: audioFixture(),
    });
    await processUpdate(env.bot.server.updateFactory.createAudioMessage(env.user, env.chat, audio));
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const repository = new ConversationRepository(env.db.db, env.repos);
    const uploads = async () => (await repository.history(thread.id)).messages.filter(m => m.role === "user").map(m => m.attachments[0]!);
    const [note, track] = await uploads();
    expect(note?.telegramVoice).toBe(true);
    expect(track).toMatchObject({ id: note!.id, telegramVoice: false, name: "voice.ogg" });

    // Pre-existing messages have no per-upload media kind, but their Telegram source ID is still available.
    await env.db.db.execute(sql`update messages set content_json = '{}' where role = 'user'`);
    const [oldNote, oldTrack] = await uploads();
    expect(oldNote?.telegramVoice).toBe(true);
    expect(oldTrack?.telegramVoice).toBeFalsy();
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

  it.each(["silence", "outage"])("retains the caption and original voice on transcription %s", async reason => {
    fetchMock.mockImplementation(async () => reason === "silence" ? Response.json({ text: "" }) : new Response(null, { status: 503 }));
    await processUpdate(voiceUpdate({ caption: "Identify this sound" }));
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const [message] = await env.repos.messages.listThread(thread.id);
    expect(message!.text_plain).toContain("Identify this sound");
    expect(message!.text_plain).toContain("Voice message from the user");
    expect(fetchMock).toHaveBeenCalled();
    expect(await env.repos.files.listForMessage(message!.id)).toMatchObject([{ type: "audio" }]);
  });

  it("transcribes only the opening voice note and keeps long text separate from the caption on web", async () => {
    const text = "Запись. ".repeat(1600).trim();
    fetchMock.mockResolvedValueOnce(Response.json({ text }));
    await processUpdate(voiceUpdate({ caption: "Please summarize" }));
    await processUpdate(voiceUpdate());
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    const prompts = (await env.repos.messages.listThread(thread.id)).filter(m => m.role === "user");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]!.text_plain).toContain("Audio transcript preview");
    expect(prompts[0]!.text_plain).not.toContain(text);
    expect(prompts[1]!.text_plain).toContain("Voice message from the user");
    expect(fetchMock).toHaveBeenCalledOnce();
    const history = await new ConversationRepository(env.db.db, env.repos).history(thread.id);
    expect(history.messages[0]?.text).toBe("Please summarize");
    expect(history.messages[0]?.attachments[0]?.transcription).toBe(text);
    expect(history.messages[2]?.attachments[0]?.telegramVoice).toBe(true);
    expect(history.messages[2]?.attachments[0]?.transcription).toBeFalsy();
  });

  it("skips automatic transcription after a text message", async () => {
    await env.bot.sendMessage(env.user, env.chat, "Hello");
    await processUpdate(voiceUpdate());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts speech recognition on /stop before accepting the opening voice", async () => {
    const started = deferred<void>();
    fetchMock.mockImplementationOnce((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      started.resolve();
    }));
    const pending = processUpdate(voiceUpdate());
    await started.promise;
    await env.bot.sendCommand(env.user, env.chat, "/stop");
    await pending;
    await expectNoAudioRecords();
    expect(env.services.routerState.activeFileJobs.size).toBe(0);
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
    expect(message!.text_plain).toContain("Audio file #");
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
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).input_audio.format).toBe(format === "webm" ? "mp3" : format);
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
    expect(message!.text_plain).toContain("Audio file #");
    expect(await env.repos.files.listForThreads([thread.id])).toEqual([expect.objectContaining({ type: "audio", extraction_status: "source_only" })]);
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

  it("lets /stop cancel registration and accepts the next voice message", async () => {
    const started = deferred<void>();
    const release = deferred<void>();
      vi.spyOn(env.repos.files, "findBySource").mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return undefined;
      });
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
