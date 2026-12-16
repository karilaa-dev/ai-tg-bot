import { randomUUID } from "node:crypto";
import { raceWithAbort } from "../../src/files/cancel.js";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runTurn } from "../../src/ai/agentTurnEngine.js";
import { CodexRuntimeManager } from "../../src/codex/runtime.js";
import { DatabaseMemoryStore } from "../../src/memory/optmem/databaseStore.js";
import { SANDBOX_TELEGRAM_FILES } from "../../src/sandbox/paths.js";
import { BotChatService } from "../../src/web/chat-service.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { deferred } from "../helpers/async.js";
import { audioFixture } from "../helpers/audio.js";
import { createGrammyEmulator } from "../helpers/grammy-emulate.js";
import { credential, localCodex } from "../helpers/localCodex.js";
import { TEST_PNG } from "../helpers/codexMedia.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(respond: Parameters<typeof localCodex>[0]) {
  const local = await localCodex(respond);
  cleanups.push(local.close);
  const runner = vi.fn<typeof runTurn>(input => runTurn({ ...input, codex }));
  const env = await createGrammyEmulator({
    privateTopics: true, turnRunner: runner, awaitTurnProcessingOnAccept: false,
    config: { CODEX_TURN_TIMEOUT_MS: 12_000, CODEX_AUTH_DIR: join(local.root, "managed") },
  });
  const { services, config, db, repos, bot, user, chat } = env;
  cleanups.push(() => env.dispose());
  const stage = vi.fn(async () => {});
  const workspace = workspaceRuntime();
  workspace.put("/old.txt", Buffer.from("superseded file"));
  const codex = new CodexRuntimeManager({
    config, db, repos, logger: services.logger,
    commandRuntime: { ...workspace, ...local.runtime, async materializeFiles({ files }) {
      await stage();
      const paths = await Promise.all(files.map(async file => {
        await Bun.write(join(local.root, file.name), file.mimeType === "audio/ogg" ? audioFixture() : TEST_PNG);
        return { fileId: file.fileId, originalName: file.name, mimeType: file.mimeType, path: SANDBOX_TELEGRAM_FILES + "/" + file.name, status: "available" as const };
      }));
      return { directory: SANDBOX_TELEGRAM_FILES, available: files.length, files: paths };
    } },
  });
  cleanups.push(async () => { await codex.dispose(); await services.turnCoordinator.waitForIdle(); });
  await bot.sendCommand(user, chat, "/start");
  const web = new BotChatService({ services, repository: new ConversationRepository(db.db, repos, 999), api: bot.api });
  const thread = await web.createThread(user.id, "Steering");
  const sends: string[] = [];
  bot.api.config.use(async (previous, method, payload, signal) => {
    if (method.startsWith("send") && !method.endsWith("Draft")) sends.push(JSON.stringify(payload));
    return previous(method, payload, signal);
  });
  const send = (text: string) => bot.sendMessage(user, chat, text, { messageThreadId: thread.topicId! });
  const submit = (text: string, questionId?: number) => web.send(user.id, thread.id, { text, questionId, requestId: randomUUID(), files: [] });
  const wait = () => services.turnCoordinator.waitForIdle(thread.id);
  const history = () => web.history(user.id, thread.id);
  return { ...env, stage, local, codex, runner, send, submit, history, thread, sends, wait, web };
}

it("rejects an old Done button if another browser request has replaced it", async () => {
  const h = await setup(() => "Resumed");
  const request = () => h.repos.messages.insert({ threadId: h.thread.id, role: "assistant", textPlain: "Sign in.",
    content: { browserHandoff: { tabId: randomUUID(), url: "https://login.example/" } } });
  const first = await request();
  await request();
  await expect(h.web.send(h.user.id, h.thread.id, { text: "Done", browserMessageId: first.id, requestId: randomUUID() }))
    .rejects.toMatchObject({ status: 409 });
  expect(h.runner).not.toHaveBeenCalled();
});

it("compacts an idle web chat through Codex and resumes from the checkpoint on Telegram", async () => {
  const h = await setup((_, n) => n === 2
    ? { item: { type: "compaction", id: "cmp_idle", encrypted_content: "idle_checkpoint" } } : "Done");
  h.config.CODEX_IDLE_COMPACTION_MIN_TOKENS = 514; // One simulated response, including cached input.
  const compact = vi.spyOn(h.services.codex, "compact").mockImplementation(h.codex.compact.bind(h.codex));
  await h.submit("Keep this context");
  await h.wait();
  const [run] = await h.repos.turnRuns.listForThread(h.thread.id);
  const expiry = run.idle_compaction_expires_at!;
  expect(expiry).toBeGreaterThan(Date.now() + 29 * 60_000);
  const sends = h.sends.length;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(expiry - 120_001);
    await h.services.conversations.scanIdleCompactions();
    expect(compact).not.toHaveBeenCalled();
    vi.setSystemTime(expiry - 120_000);
    await h.services.conversations.scanIdleCompactions();
    await vi.waitFor(() => expect(compact).toHaveBeenCalledOnce());
    await h.services.conversations.waitForCompactions();
    expect(h.local.methods.filter(m => m === "thread/compact/start")).toHaveLength(1);
    expect(h.sends).toHaveLength(sends);
    const { messages } = await h.history();
    expect(messages.map(m => m.role)).toEqual(["user", "assistant", "system"]);
    expect(messages.at(-1)?.action).toMatchObject({ automatic: true, status: "succeeded" });
    expect((await h.repos.threads.get(h.thread.id))?.codex_memory_revision).toBeNull();
  } finally { vi.useRealTimers(); }
  await h.send("Continue");
  await h.wait();
  expect(JSON.stringify(h.local.requests.at(-1)?.payload.input)).toContain("idle_checkpoint");
  expect(await h.repos.turnRuns.listForThread(h.thread.id)).toHaveLength(2);
}, 30_000);

it("keeps both Telegram voice notes in native Codex audio and saves only the opening transcript on web", async () => {
  const h = await setup(() => "Heard");
  const speech = vi.fn(async () => Response.json({ text: "Opening words" }));
  vi.stubGlobal("fetch", speech);
  try {
    for (let i = 0; i < 2; i++) {
      const voice = h.bot.server.fileState.storeVoice(2, { mimeType: "audio/ogg", content: audioFixture() });
      const update = h.bot.server.updateFactory.createVoiceMessage(h.user, h.chat, voice);
      update.message!.message_thread_id = h.thread.topicId!;
      update.message!.is_topic_message = true;
      await h.bot.processUpdatesConcurrently([update]);
      await h.wait();
      const input = h.local.requests.at(-1)!.payload.input as Array<{ role?: string }>;
      const prompt = JSON.stringify(input.findLast(item => item.role === "user"));
      expect(prompt).toContain("input_audio");
      expect(prompt).toContain(audioFixture().toString("base64"));
      expect(prompt.includes("Opening words")).toBe(i === 0);
    }
    expect(speech).toHaveBeenCalledOnce();
    const { messages } = await h.history();
    expect(messages[0]?.attachments[0]?.transcription).toBe("Opening words");
    expect(messages[2]?.attachments[0]?.transcription).toBeFalsy();
    expect(messages.at(-1)?.text).toBe("Heard");
  } finally {
    vi.unstubAllGlobals();
  }
}, 30_000);

it("steers one live Codex turn with Telegram text and a web attachment in order", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  const h = await setup(async (_, n) => {
    if (n === 1) {
      started.resolve();
      await release.promise;
      return { name: "search_thread", arguments: { query: "report" } };
    }
    return "Revised answer";
  });
  try {
    await h.send("Make a report");
    await started.promise;
    const wake = vi.spyOn(DatabaseMemoryStore.prototype, "open");
    cleanups.push(async () => { wake.mockRestore(); });
    await h.send("Keep it short");
    const update = { text: "Use this image", requestId: randomUUID(), files: [new File([new Uint8Array(TEST_PNG)], "sample.png", { type: "image/png" })] };
    const accepted = await h.web.send(h.user.id, h.thread.id, update);
    expect(accepted.queued).toBe(false);
    expect(await h.web.send(h.user.id, h.thread.id, update)).toEqual(accepted);
    expect((await h.history()).thread.activity).toMatchObject({ state: "generating", queuedTurns: 0 });
    await vi.waitFor(() => expect(h.local.methods.filter(m => m === "turn/steer")).toHaveLength(2), { timeout: 4500 });
    expect(wake).not.toHaveBeenCalled();
  } finally { release.resolve(); }
  await h.wait();
  expect(h.runner).toHaveBeenCalledOnce();
  const context = JSON.stringify(h.local.requests.at(-1)?.payload.input);
  expect(context).toContain("Make a report");
  expect(context).toContain("Keep it short");
  expect(context.indexOf("Use this image")).toBeGreaterThan(context.indexOf("Keep it short"));
  expect(context).toContain("data:image/");
  expect(context).toContain("sample.png");
  expect(context).toContain("Current reply surface is the website.");
  expect(context).toContain("Proactively compose useful OpenUI");
  const messages = await h.repos.messages.listThread(h.thread.id);
  expect(messages.map(m => m.role)).toEqual(["user", "user", "user", "assistant"]);
  expect(messages.at(-1)?.text_plain).toBe("Revised answer");
  expect(h.sends.filter(text => text.includes("🌐 Use this image"))).toHaveLength(1);
  expect(h.sends.join(" ")).toContain("Revised answer");
  expect((await h.repos.files.listForThreads([h.thread.id])).map(file => file.name)).toEqual(["sample.png"]);
  expect(await h.repos.turnActivity.pending(Date.now())).toEqual([]);
}, 20_000);

it("runs a correction from the durable queue when staging recovers on the next turn", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  const h = await setup(async (_, n) => {
    if (n === 1) {
      started.resolve();
      await release.promise;
      return "Original answer";
    }
    return "Updated answer";
  });
  try {
    await h.send("Make a report");
    await raceWithAbort(started.promise, AbortSignal.timeout(5000));
    h.stage.mockRejectedValueOnce(new Error("Staging unavailable"));
    const received = await h.web.send(h.user.id, h.thread.id, {
      text: "Use this image", requestId: randomUUID(), files: [new File([new Uint8Array(TEST_PNG)], "sample.png", { type: "image/png" })],
    });
    expect(received.queued).toBe(false);
    await vi.waitFor(() => expect(h.stage).toHaveBeenCalledOnce(), { timeout: 5000 });
  } finally {
    release.resolve();
  }
  await h.wait();
  expect(h.runner).toHaveBeenCalledTimes(2);
  expect(h.local.methods).not.toContain("turn/steer");
  expect(h.stage).toHaveBeenCalledTimes(2);
  const input = JSON.stringify(h.local.requests[1].payload.input);
  expect(input).toContain("Use this image");
  expect(input).toContain("data:image/");
  expect((await h.history()).messages.filter(m => m.role === "assistant").map(m => m.text)).toEqual(["Original answer", "Updated answer"]);
}, 20_000);

async function setupQuestions(respond: Parameters<typeof localCodex>[0]) {
  const h = await setup(respond);
  h.config.CODEX_QUESTIONS_ENABLED = true;
  return h;
}

const question = {
  name: "request_user_input", arguments: { questions: [{
    id: "format", header: "File", question: "Which format?", options: [
      { label: "PDF", description: "Read-only" }, { label: "DOCX", description: "Editable" },
    ],
  }] },
};

it.each(["text", "video"])("queues an incoming video behind a live %s turn and rechecks connector permissions", async first => {
  const h = await setupQuestions((_, n) => n === 1 ? question : "Done");
  await h.codex.credentials.saveLogin(credential);
  const video = (name: string) => h.web.send(h.user.id, h.thread.id, {
    text: "Inspect " + name, requestId: randomUUID(), files: [new File([name], name, { type: "video/mp4" })],
  });
  if (first === "text") await h.send("Prepare a report");
  else await video("earlier.mp4");
  await vi.waitFor(async () => {
    expect((await h.repos.messages.latest(h.thread.id))?.kind).toBe("question");
  }, { timeout: 5000 });
  expect((await video("later.mp4")).queued).toBe(true);
  await h.wait();
  expect(h.runner).toHaveBeenCalledTimes(2);
  expect(h.local.methods).not.toContain("turn/steer");
  expect(h.local.methods.filter(method => method === "configRequirements/read")).toHaveLength(first === "text" ? 1 : 2);
  expect(JSON.stringify(h.local.requests[1]!.payload.input)).not.toContain("later.mp4");
  expect(JSON.stringify(h.local.requests[2]!.payload.input)).toContain("later.mp4");
  const prompt = (await h.repos.messages.listThread(h.thread.id)).find(message => message.kind === "question");
  expect(JSON.parse(prompt!.content_json)).not.toHaveProperty("question");
}, 20_000);

it.each(["telegram", "web"])("returns a %s reply to a blocking Codex question without a second turn", async client => {
  const h = await setupQuestions((_, n) => n === 1 ? question : "Thanks");
  const closed: number[] = [];
  h.bot.api.config.use(async (previous, method, payload, signal) => {
    if (method === "editMessageReplyMarkup" && "message_id" in payload && payload.message_id) closed.push(payload.message_id);
    return previous(method, payload, signal);
  });
  await h.send("Prepare a report");
  const prompt = await vi.waitFor(async () => {
    const message = await h.repos.messages.latest(h.thread.id);
    expect(message?.text_plain).toContain("Which format?");
    expect(message?.tg_message_id).toBeTruthy();
    return message!;
  }, { timeout: 5000 });
  const projected = (await h.history()).messages.at(-1);
  expect(projected?.questionOptions).toEqual(["PDF", "DOCX"]);
  expect(projected?.canFork).toBeFalsy();
  const source = {
    message_id: prompt.tg_message_id!, date: Math.floor(Date.now()/1000), message_thread_id: h.thread.topicId!,
    text: prompt.text_plain, chat: h.chat, from: h.bot.botInfo,
  };
  const callback = `cq:${prompt.id}:1`;
  expect(h.sends.join(" ")).toContain(callback);
  if (client === "telegram") {
    await h.bot.clickButton({ ...h.user, id: 222 }, h.chat, callback, source);
    expect((await h.repos.messages.latest(h.thread.id))?.id).toBe(prompt.id);
    await h.bot.clickButton(h.user, h.chat, callback, source);
  } else {
    await h.submit("Plain text please");
  }
  await h.wait();
  expect(h.runner).toHaveBeenCalledOnce();
  expect(h.local.methods).not.toContain("turn/steer");
  const messages = await h.repos.messages.listThread(h.thread.id);
  expect(messages.map(m => m.text_plain)).toEqual(["Prepare a report", expect.stringContaining("Which format?"),
    client === "web" ? "Plain text please" : "DOCX", "Thanks"]);
  expect(JSON.stringify(h.local.requests.at(-1)?.payload.input)).toContain(client === "web" ? "Plain text please" : "DOCX");
  expect((await h.history()).messages.at(-1)?.canFork).toBe(true);
  if (client === "web") expect(closed).toContain(prompt.tg_message_id);
  await h.bot.clickButton(h.user, h.chat, callback, source);
  expect((await h.repos.messages.listThread(h.thread.id)).length).toBe(4);
}, 20_000);

it("rejects a late Telegram tap after the web answer advances to the next blocking question", async () => {
  const first = question.arguments.questions[0];
  const h = await setupQuestions((_, n) => n === 1 ? { ...question, arguments: {
    questions: [first, { ...first, id: "copy", question: "Copy format?" }],
  } } : "Thanks");
  const tapped = deferred<void>();
  const acknowledge = deferred<void>();
  h.bot.api.config.use(async (previous, method, payload, signal) => {
    if (method === "answerCallbackQuery") {
      tapped.resolve();
      await acknowledge.promise;
    }
    return previous(method, payload, signal);
  });
  const waitForPrompt = (title: string) => vi.waitFor(async () => {
    const prompt = await h.repos.messages.latestQuestion(h.thread.id);
    expect(prompt?.text_plain).toContain(title);
    expect(prompt?.tg_message_id).toBeTruthy();
    return prompt!;
  }, { timeout: 5000 });
  await h.send("Choose");
  const a = await waitForPrompt("Which format?");
  const click = h.bot.clickButton(h.user, h.chat, "cq:" + a.id + ":1", {
    message_id: a.tg_message_id!, date: Math.floor(Date.now() / 1000), message_thread_id: h.thread.topicId!,
    text: a.text_plain, chat: h.chat, from: h.bot.botInfo,
  });
  try {
    await raceWithAbort(tapped.promise, AbortSignal.timeout(5000));
    await h.submit("PDF", a.id);
    const b = await waitForPrompt("Copy format?");
    acknowledge.resolve();
    await click;
    expect(h.sends.join(" ")).toContain("This question is closed.");
    expect((await h.history()).messages.at(-1)?.questionId).toBe(b.id);
    await h.submit("My other choice", b.id);
    await h.wait();
    const result = (h.local.requests.at(-1)?.payload.input as { output?: string }[]).at(-1)?.output;
    expect(JSON.parse(result!)).toMatchObject({ answers: { format: { answers: ["PDF"] }, copy: { answers: ["My other choice"] } } });
  } finally {
    acknowledge.resolve();
  }
}, 15_000);

it("hands the native answer to Codex while the previous Telegram keyboard edit is still pending", async () => {
  const editing = deferred<void>();
  const release = deferred<void>();
  const h = await setupQuestions((_, n) => n === 1 ? question : "Thank you");
  h.bot.api.config.use(async (previous, method, payload, signal) => {
    if (method === "editMessageReplyMarkup") {
      editing.resolve();
      await release.promise;
    }
    return previous(method, payload, signal);
  });
  await h.send("Choose");
  await vi.waitFor(async () => expect((await h.history()).messages.at(-1)?.questionOptions).toBeTruthy(), { timeout: 5000 });
  try {
    await h.submit("PDF");
    await raceWithAbort(editing.promise, AbortSignal.timeout(5000));
    await vi.waitFor(() => expect(h.local.requests).toHaveLength(2), { timeout: 3000 });
    const result = (h.local.requests[1].payload.input as { output?: string }[]).at(-1)?.output;
    expect(JSON.parse(result!)).toEqual({ answers: { format: { answers: ["PDF"] } } });
  } finally {
    release.resolve();
    await h.wait();
  }
}, 15_000);

it.each([true, false])("offers web recovery after topic deletion only if enabled (%s)", async enabled => {
  const h = await setupQuestions((_, n) => n === 1 ? question : "Thanks");
  h.config.WEB_ENABLED = enabled;
  h.config.WEB_PUBLIC_URL = "https://chat.example.com";
  const general: Record<string, unknown>[] = [];
  h.bot.api.config.use(async (previous, method, payload, signal) => {
    if (method === "sendMessage" && "text" in payload && String(payload.text).includes("Which format?")) {
      if ("message_thread_id" in payload && payload.message_thread_id) {
        return { ok: false, error_code: 400, description: "Bad Request: message thread not found" } as never;
      }
      general.push(payload as Record<string, unknown>);
    }
    return previous(method, payload, signal);
  });
  await h.send("Choose");
  await vi.waitFor(() => expect(general).toHaveLength(1), { timeout: 5000 });
  expect(general[0].reply_markup).toBeUndefined();
  if (!enabled) {
    expect(general[0].text).not.toContain("website");
    expect(general[0].text).toContain("Start a new chat");
    await h.wait();
    const output = (h.local.requests[1].payload.input as { output?: string }[]).at(-1)?.output;
    expect(JSON.parse(output!)).toEqual({ answers: {} });
    return;
  }
  const prompt = (await h.history()).messages.at(-1)!;
  expect(prompt.questionOptions).toEqual(["PDF", "DOCX"]);
  expect(general[0].text).toContain("website");
  await h.submit("PDF", prompt.id);
  await h.wait();
  expect((await h.history()).messages.at(-1)?.text).toBe("Thanks");
}, 15_000);

it.each([
  { mixed: false, intermediate: false }, { mixed: true, intermediate: false },
  { mixed: false, intermediate: true }, { mixed: true, intermediate: true },
  { mixed: true, intermediate: true, stale: true },
])("drops replays during a draft commit %j", async ({ mixed, intermediate, stale }) => {
  const questions = [{ title: "First city?" }, { title: "Second city?" }];
  if (intermediate) questions.push({ title: "Third city?" });
  const h = await setupQuestions((_, n) => n === 1 ? { name: "request_user_input_async",
    arguments: { questions } } : n === 2 ? "Sent questions" : "Thanks");
  await h.send("Choose cities");
  await h.wait();
  const { messages, turnRuns } = h.repos;
  const writing = deferred<void>();
  const release = deferred<void>();
  const committed = deferred<void>();
  const edit = messages.editTelegramQuestion.bind(messages);
  vi.spyOn(messages, "editTelegramQuestion").mockImplementationOnce(async (...args) => {
    writing.resolve();
    await raceWithAbort(release.promise, AbortSignal.timeout(5000));
    const saved = await edit(...args);
    committed.resolve();
    return saved;
  });
  const first = "Kyoto".repeat(620);
  const second = mixed ? "Osaka".repeat(620) : "Tokyo";
  const tail = { ...h.bot.server.updateFactory.createTextMessage(h.user, h.chat, "Tokyo",
    { messageThreadId: h.thread.topicId! }), update_id: 100 };
  try {
    await h.send(first);
    await h.bot.handleUpdate(tail);
    await raceWithAbort(writing.promise, AbortSignal.timeout(5000));
    // The timer removed the burst. The first edit can commit between the
    // ownership precheck and the draft read, or even after that read.
    if (mixed) await h.send(second);
    if (stale) vi.spyOn(messages, "editTelegramQuestion").mockImplementationOnce(async (...args) => {
      release.resolve();
      await raceWithAbort(committed.promise, AbortSignal.timeout(5000));
      return edit(...args);
    });
    const seen = turnRuns.hasTelegramUpdate.bind(turnRuns);
    const precheck = vi.spyOn(turnRuns, "hasTelegramUpdate").mockImplementationOnce(async id => {
      const duplicate = await seen(id);
      if (stale) return duplicate;
      release.resolve();
      await raceWithAbort(committed.promise, AbortSignal.timeout(5000));
      return duplicate;
    });
    const accept = vi.spyOn(turnRuns, "accept");
    const sent = h.sends.length;
    await h.bot.handleUpdate(tail);
    expect(await precheck.mock.results[0].value).toBe(false);
    if (!mixed) {
      expect(accept).toHaveBeenCalledTimes(intermediate ? 0 : 1);
      expect(await turnRuns.listForThread(h.thread.id)).toHaveLength(1);
      expect(h.sends).toHaveLength(sent);
      expect((await h.history()).messages.at(-1)?.questionProgress?.step).toBe(1);
      await h.send(second);
    }
    if (intermediate) {
      await vi.waitFor(async () => expect((await h.history()).messages.at(-1)?.questionProgress?.step).toBe(2), { timeout: 5000 });
      expect(accept).not.toHaveBeenCalled();
      await h.send("Nara");
    }
    await vi.waitFor(() => expect(h.runner).toHaveBeenCalledTimes(2), { timeout: 5000 });
  } finally {
    release.resolve();
  }
  await h.wait();
  const rows = await messages.listThread(h.thread.id);
  expect(rows.filter(row => row.role === "user")).toHaveLength(2);
  expect(JSON.parse(rows.at(-2)!.content_json).questionId).toBe(rows[1].id);
  expect(rows.at(-2)?.text_plain).toBe("First city? — " + first + "\n\nTokyo\nSecond city? — " + second
    + (intermediate ? "\nThird city? — Nara" : ""));
}, 15_000);

it.each([false, true])("deduplicates Telegram field updates, including split messages (%s)", async split => {
  const h = await setupQuestions((_, n) => n === 1 ? { name: "request_user_input_async",
    arguments: { questions: [{ title: "First city?" }, { title: "Second city?" }] } } : n === 2 ? "Sent 2 questions" : "Thanks");
  await h.send("Choose cities");
  await h.wait();
  const parts = split ? ["Kyoto".repeat(620), "Tokyo"] : ["Kyoto"];
  // The emulator's factory and sendMessage helper have independent counters.
  const updates = parts.map((part, i) => ({
    ...h.bot.server.updateFactory.createTextMessage(h.user, h.chat, part, { messageThreadId: h.thread.topicId! }), update_id: 100 + i,
  }));
  for (const update of updates) {
    await h.bot.handleUpdate(update);
    await h.bot.handleUpdate(update);
  }
  await vi.waitFor(async () => expect((await h.history()).messages.at(-1)?.questionProgress?.step).toBe(1), { timeout: 5000 });
  for (const update of updates) {
    expect(await h.repos.turnRuns.hasTelegramUpdate(update.update_id)).toBe(true);
    await h.bot.handleUpdate(update);
  }
  expect((await h.history()).messages.at(-1)?.questionProgress?.step).toBe(1);
  expect(h.runner).toHaveBeenCalledOnce();
  await h.send(parts.at(-1)!);
  await h.wait();
  expect((await h.history()).messages.at(-2)?.text).toBe("First city? — " + parts.join("\n\n") + "\nSecond city? — " + parts.at(-1));
  for (const update of updates) await h.bot.handleUpdate(update);
  expect(h.runner).toHaveBeenCalledTimes(2);
}, 15_000);

it("closes existing cards on both clients when questions are disabled", async () => {
  const h = await setupQuestions(() => "Which format?\n1. PDF\n2. DOCX");
  await h.send("Start");
  await h.wait();
  const prompt = (await h.history()).messages.at(-1)!;
  expect(prompt.questionOptions).toEqual(["PDF", "DOCX"]);
  const saved = (await h.repos.messages.get(prompt.id))!;
  h.config.CODEX_QUESTIONS_ENABLED = false;
  const plain = (await h.history()).messages.at(-1)!;
  expect(plain.text).toBe(prompt.text);
  expect(plain.questionItems).toBeUndefined();
  await expect(h.submit("PDF", prompt.id)).rejects.toThrow("question is closed");
  await h.bot.clickButton(h.user, h.chat, `cq:${prompt.id}:0`, {
    message_id: saved.tg_message_id!, date: Math.floor(Date.now()/1000), message_thread_id: h.thread.topicId!,
    text: prompt.text, chat: h.chat, from: h.bot.botInfo,
  });
  await h.wait();
  expect(h.runner).toHaveBeenCalledOnce();
  await h.send("Just text");
  await h.wait();
  expect(h.runner).toHaveBeenCalledTimes(2);
  expect((await h.history()).messages.at(-1)?.questionItems).toBeUndefined();
}, 20_000);

it("accepts an async choice once after the final answer, then rejects its old keyboard", async () => {
  const h = await setupQuestions((_, n) => n === 1
    ? { name: "request_user_input_async", arguments: { questions: [{ title: "Which format?", options: ["PDF", "DOCX"] }] } }
    : n === 2 ? "The PDF is smaller than the DOCX" : "Using PDF");
  await h.send("Start");
  await h.wait();
  const messages = (await h.history()).messages;
  const prompt = messages.find(message => message.questionAsync)!;
  expect(prompt.questionOptions).toEqual(["PDF", "DOCX"]);
  expect(messages.at(-1)?.text).toBe("The PDF is smaller than the DOCX");
  const stored = await h.repos.messages.get(prompt.id);
  const source = {
    message_id: stored!.tg_message_id!, date: Math.floor(Date.now()/1000), message_thread_id: h.thread.topicId!,
    text: prompt.text, chat: h.chat, from: h.bot.botInfo,
  };
  const callback = `cq:${prompt.id}:0`;
  await h.bot.clickButton(h.user, h.chat, callback, source);
  await h.wait();
  await h.bot.clickButton(h.user, h.chat, callback, source);
  await h.wait();
  expect((await h.history()).messages.slice(-2).map(message => message.text)).toEqual(["PDF", "Using PDF"]);
  expect(h.runner).toHaveBeenCalledTimes(2);
}, 20_000);

it.each([false, true])("mirrors a web reply only when it cannot fit on the Telegram card (%s)", async long => {
  const h = await setupQuestions((_, n) => n === 1 ? { name: "request_user_input_async",
    arguments: { questions: [{ title: "What should I add?" }] } } : n === 2 ? "Sent a question" : "Thanks");
  await h.send("Start");
  await h.wait();
  const prompt = (await h.history()).messages.find(message => message.questionAsync)!;
  const answer = long ? "x".repeat(4100) + "end" : "Short answer";
  h.sends.length = 0;
  await h.submit(answer, prompt.id);
  await h.wait();
  const mirror = h.sends.flatMap(payload => {
    const sent = JSON.parse(payload);
    return sent.text?.startsWith("🌐 ") || sent.text?.startsWith("xxx") ? [sent.text] : [];
  }).join("");
  expect(mirror).toBe(long ? "🌐 " + answer : "");
}, 15_000);

it("withdraws unanswered choices on stop without executing another turn", async () => {
  const h = await setupQuestions(() => question);
  await h.send("Prepare a report");
  const prompt = await vi.waitFor(async () => {
    const row = await h.repos.messages.latest(h.thread.id);
    expect(row?.kind).toBe("question");
    expect(row?.tg_message_id).toBeTruthy();
    return row!;
  }, { timeout: 5000 });
  await h.bot.sendCommand(h.user, h.chat, "/stop", { messageThreadId: h.thread.topicId! });
  await h.wait();
  const saved = (await h.history()).messages.find(message => message.id === prompt.id);
  expect(saved?.text).toContain("Which format?");
  expect(saved?.questionOptions).toBeUndefined();
  await h.bot.clickButton(h.user, h.chat, `cq:${prompt.id}:1`, {
    message_id: prompt.tg_message_id!, date: Math.floor(Date.now()/1000), message_thread_id: h.thread.topicId!,
    text: prompt.text_plain, chat: h.chat, from: h.bot.botInfo,
  });
  expect(h.runner).toHaveBeenCalledOnce();
  expect(h.local.methods).toContain("turn/interrupt");
}, 20_000);

it("keeps async questions grouped and submits checked Telegram choices as one reply", async () => {
  const h = await setupQuestions((_, n) => n === 1 ? { name: "request_user_input_async", arguments: { questions: [
    { title: "Surprises?", options: ["Yes", "Depends"] },
    { title: "Choose multiple gifts", options: ["Trips", "Music"] },
    { title: "Where would you go?" },
  ] } } : n === 2 ? "Ready" : "Thanks");
  const edits: string[] = [];
  h.bot.api.config.use(async (previous, method, payload, signal) => {
    if (method === "editMessageText") {
      edits.push(JSON.stringify(payload));
    }
    return previous(method, payload, signal);
  });
  await h.send("Quiz");
  await h.wait();
  const prompt = (await h.repos.messages.listThread(h.thread.id)).find(row => row.kind === "question")!;
  expect(prompt.text_plain).toBe("Surprises?\n1. Yes\n2. Depends\n\nChoose multiple gifts\n1. Trips\n2. Music\n\nWhere would you go?");
  const web = (await h.history()).messages.find(message => message.id === prompt.id);
  expect(web?.questionItems).toHaveLength(3);
  expect(web?.questionItems?.[2].choices).toEqual([]);
  const source = {
    message_id: prompt.tg_message_id!, date: Math.floor(Date.now()/1000), message_thread_id: h.thread.topicId!,
    text: prompt.text_plain, chat: h.chat, from: h.bot.botInfo,
  };
  const click = (action: string) => h.bot.clickButton(h.user, h.chat, `cq:${prompt.id}:${action}`, source);
  await click("send:0:0");
  await click("3:0:0"); // Not a visible choice.
  expect(edits).toHaveLength(0);
  await click("1:0:0");
  expect(edits.at(-1)).toContain("2/3 · Choose multiple gifts");
  await click("0:0:0"); // Stale callback from the previous step.
  await click("0:1:0");
  await click("1:1:0");
  expect(edits.at(-1)).toContain("✓ Trips");
  expect(edits.at(-1)).toContain("✓ Music");
  await click("back:1:0");
  expect(edits.at(-1)).toContain("✓ Depends");
  await click("next:0:0");
  await click("next:1:0");
  expect(edits.at(-1)).toContain("Send your answer in a message.");
  expect(edits.at(-1)).not.toContain("Write in");
  expect(h.runner).toHaveBeenCalledTimes(1);
  const first = "Kyoto".repeat(620);
  await h.send(first);
  await h.send("and Tokyo");
  await vi.waitFor(() => expect(h.runner).toHaveBeenCalledTimes(2), { timeout: 5000 });
  await h.wait();
  expect(edits.some(edit => edit.includes("✓ Answers sent") && !edit.includes("Kyoto"))).toBe(true);
  await click("send:2:0");
  expect(h.runner).toHaveBeenCalledTimes(2);
  expect((await h.history()).messages.at(-2)?.text).toBe("Surprises? — Depends\nChoose multiple gifts — Trips, Music\nWhere would you go? — " + first + "\n\nand Tokyo");
}, 20_000);

it.each(["telegram", "web"])("keeps a %s quiz visible on both clients without a second receipt", async client => {
  const h = await setupQuestions((_, n) => n === 1 ? { name: "request_user_input_async", arguments: { questions: [
    { title: "Любишь концерты?", options: ["Да", "Нет"] },
    { title: "На сколько из 10 ты оцениваешь свой талант?" },
    { title: "Какой песней ты бы открыл концерт?" },
  ] } } : n === 2 ? "Отправил ещё 4 вопроса 🎵 Жду ответы!" : "Спасибо");
  await (client === "web" ? h.submit("Ещё раз") : h.send("Ещё раз"));
  await h.wait();
  const { messages } = await h.history();
  expect(messages).toHaveLength(2);
  const prompt = messages[1];
  expect(prompt.questionItems?.[1].choices).toHaveLength(10);
  expect(prompt.canFork).toBe(true);
  expect(h.sends.join(" ")).not.toMatch(/Жду ответы|Thought for|Write in/);
  expect(h.sends.join(" ")).toContain("Свой ответ");
  expect(h.sends.find(payload => payload.includes("Свой ответ"))).not.toContain("reply_parameters");
  const stored = await h.repos.messages.get(prompt.id);
  const callback = 'cq:' + prompt.id + ':0:0:0';
  const source = {
    message_id: stored!.tg_message_id!, date: Math.floor(Date.now()/1000), message_thread_id: h.thread.topicId!,
    text: prompt.text, chat: h.chat, from: h.bot.botInfo,
  };
  if (client === "web") {
    await h.bot.clickButton(h.user, h.chat, callback, source);
    await h.send("8");
    expect((await h.history()).messages.at(-1)?.questionProgress).toMatchObject({ step: 2, selected: [[0], [7], []] });
    expect(h.runner).toHaveBeenCalledOnce();
    await h.send("Книга");
  } else {
    const answer = "Любишь концерты? — Да\nНа сколько из 10 ты оцениваешь свой талант? — 8\nКакой песней ты бы открыл концерт? — Книга";
    const submissions = await Promise.allSettled([h.submit(answer, prompt.id), h.submit(answer, prompt.id)]);
    expect(submissions.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(submissions.find(item => item.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  }
  await h.wait();
  await h.bot.clickButton(h.user, h.chat, callback, source);
  expect(h.runner).toHaveBeenCalledTimes(2);
  await expect(h.submit("Another answer", prompt.id)).rejects.toMatchObject({ status: 409 });
  expect(h.sends.filter(payload => payload.includes("талант? — 8") && payload.includes("— Книга"))).toHaveLength(client === "telegram" ? 1 : 0);
  expect((await h.history()).messages.at(-2)?.text).toContain("талант? — 8\nКакой песней ты бы открыл концерт? — Книга");
}, 20_000);
