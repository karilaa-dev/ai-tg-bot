import { DeviceError } from "../../src/devices/errors.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { testConnection } from "../helpers/device.js";
import { computerFilePath, uploadPath } from "../../src/devices/files.js";
import { userInput } from "../../src/codex/inputs.js";
import type { ThreadBridge } from "../../src/codex/threadBridge.js";
import type { MessageRow } from "../../src/db/types.js";
import type { DeviceWorkspace } from "../../src/web/device-types.js";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { GrammyError } from "grammy";
import { createGrammyEmulator, type GrammyEmulator } from "../helpers/grammy-emulate.js";
import { BotChatService } from "../../src/web/chat-service.js";
import { conditionalJson } from "../../src/web/chat-routes.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { DatabaseMemoryStore } from "../../src/memory/optmem/databaseStore.js";
import { sendFinal } from "../../src/ai/responseDelivery.js";
import { TEST_PNG } from "../helpers/workspaceRuntime.js";
import { deferred } from "../helpers/async.js";
import { savedRestaurantOpenUi } from "./openui-saved-fixture.js";
import { UploadBudget } from "../../src/web/upload-budget.js";
import { UploadRecovery } from "../../src/web/upload-recovery.js";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

async function pairedInput(message: MessageRow, device: DeviceWorkspace, steering = false, threadId = message.thread_id) {
  // No file resolver, database or transport is available during input rendering.
  const bridge = { device, thread: { id: threadId } } as ThreadBridge;
  const { input, clientUserMessageId } = await userInput(bridge, message, new AbortController().signal, steering);
  expect(clientUserMessageId).toBe(String(message.id));
  expect(input).toHaveLength(1);
  if (input[0]?.type !== "text") throw new Error("PC uploads should have a text-only model input");
  return input[0].text;
}

describe("shared web and Telegram conversations", () => {
  let env: GrammyEmulator;
  let chat: BotChatService;
  let calls: { method: string; payload: unknown }[];
  beforeEach(async () => {
    env = await createGrammyEmulator({ privateTopics: true });
    await env.bot.sendCommand(env.user, env.chat, "/start");
    chat = new BotChatService({ services: env.services,
      repository: new ConversationRepository(env.db.db, env.repos, 999), api: env.bot.api });
    calls = [];
    env.bot.api.config.use((previous, method, payload, signal) => {
      calls.push({ method, payload });
      return previous(method, payload, signal);
    });
  });
  afterEach(async () => { await env.dispose(); });

  it("fetches the account's Telegram photo once, at a sharp size, and only when it is an image", async () => {
    let photos: { file_id: string; width: number }[][] = [[{ file_id: "small", width: 64 }, { file_id: "medium", width: 160 }, { file_id: "large", width: 640 }]];
    const lookups: unknown[] = [];
    env.bot.api.config.use((previous, method, payload, signal) => {
      if (method !== "getUserProfilePhotos") return previous(method, payload, signal);
      lookups.push(payload);
      return Promise.resolve({ ok: true, result: { total_count: photos.length, photos: photos.map(sizes => sizes.map(size => ({ ...size, file_unique_id: size.file_id, height: size.width }))) } } as never);
    });
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]);
    const downloads: string[] = [];
    let download = async (fileId: string) => { downloads.push(fileId); return jpeg; };
    const service = () => new BotChatService({ services: env.services, repository: new ConversationRepository(env.db.db, env.repos, 999), api: env.bot.api,
      downloadFile: async input => ({ bytes: Buffer.from(await download(input.fileId)) }) as never });

    const photo = service();
    expect(await photo.avatar(env.user.id)).toEqual({ bytes: Buffer.from(jpeg), mime: "image/jpeg" });
    await photo.avatar(env.user.id);
    expect(downloads).toEqual(["medium"]);
    expect(lookups).toEqual([{ user_id: env.user.id, limit: 1 }]);
    await expect(photo.avatar(env.user.id + 1)).rejects.toThrow();

    download = async fileId => { downloads.push(fileId); throw new Error("Telegram is unavailable"); };
    const retried = service();
    expect(await retried.avatar(env.user.id)).toBeNull();
    download = async fileId => { downloads.push(fileId); return new TextEncoder().encode("<html>not a photo</html>"); };
    expect(await retried.avatar(env.user.id)).toBeNull();
    photos = [];
    expect(await service().avatar(env.user.id)).toBeNull();
    expect(downloads).toEqual(["medium", "medium", "medium"]);
  });

  it("returns the saved restaurant visualization through owner-scoped chat history", async () => {
    const thread = await chat.createThread(env.user.id, "Restaurant comparison");
    const text = "Din Tai Fung, Monsoon, Carmine’s and Seastar are four downtown Bellevue options.";
    const saved = await env.repos.messages.insert({ threadId: thread.id, role: "assistant", textPlain: text,
      content: { text, openui: savedRestaurantOpenUi } });
    const history = await chat.history(env.user.id, thread.id);
    expect(history.thread.origin).toBe("web");
    expect(history.messages).toEqual([expect.objectContaining({ id: saved.id, text, openui: savedRestaurantOpenUi })]);
    await expect(chat.history(env.user.id + 1, thread.id)).rejects.toThrow();
  });

  it("stops a Telegram attachment download from the website in the same thread", async () => {
    await env.dispose();
    const started = deferred<void>();
    env = await createGrammyEmulator({ downloadFile: async ({ signal }) => {
      started.resolve();
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return { bytes: Buffer.from("unreachable") };
    } });
    chat = new BotChatService({ services: env.services,
      repository: new ConversationRepository(env.db.db, env.repos, 999), api: env.bot.api });
    const sending = env.bot.sendDocument(env.user, env.chat, {
      fileName: "pending.bin", mimeType: "application/octet-stream", content: Buffer.from("pending"),
    });
    await started.promise;
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    await chat.stop(env.user.id, thread.id);
    await sending;
    expect(env.services.routerState.activeFileJobs.size).toBe(0);
    expect(await env.repos.files.listForThreads([thread.id])).toEqual([]);
    expect(await env.repos.turnRuns.listForThread(thread.id)).toEqual([]);
  });

  it.each([1, 2])("website Stop cancels an album during item %s and ignores late items", async blockedPart => {
    await env.dispose();
    const started = deferred<void>();
    let downloads = 0;
    env = await createGrammyEmulator({ downloadFile: async ({ signal }) => {
      downloads += 1;
      if (downloads === blockedPart) {
        started.resolve();
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) reject(signal.reason);
          else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return { bytes: Buffer.from(`part-${downloads}`) };
    } });
    chat = new BotChatService({ services: env.services,
      repository: new ConversationRepository(env.db.db, env.repos, 999), api: env.bot.api });
    const part = (number: number) => {
      const document = env.bot.server.fileState.storeDocument(`part-${number}.bin`, "application/octet-stream", {
        content: Buffer.from(`part-${number}`),
      });
      const update = env.bot.server.updateFactory.createDocumentMessage(env.user, env.chat, document);
      if (!update.message) throw new Error("Missing album message");
      update.message.media_group_id = "stopped-from-web";
      return update;
    };
    if (blockedPart === 2) await env.bot.processUpdatesConcurrently([part(1)]);
    const processing = env.bot.processUpdatesConcurrently([part(blockedPart)]);
    await started.promise;
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    await chat.stop(env.user.id, thread.id);
    await processing;
    await env.bot.processUpdatesConcurrently([part(3)]);
    expect(downloads).toBe(blockedPart);
    expect(env.services.routerState.pendingMediaGroups.size).toBe(0);
    expect(env.services.routerState.activeFileJobs.size).toBe(0);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(await env.repos.turnRuns.listForThread(thread.id)).toEqual([]);
  });

  it("website Stop cancels a pending Telegram text burst", async () => {
    await env.bot.sendMessage(env.user, env.chat, "Pending text ".repeat(300));
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    expect(env.services.routerState.pendingTextBursts.size).toBe(1);
    await chat.stop(env.user.id, thread.id);
    expect(env.services.routerState.pendingTextBursts.size).toBe(0);
    await new Promise(resolve => setTimeout(resolve, 1_100));
    expect(await env.repos.turnRuns.listForThread(thread.id)).toEqual([]);
  });

  it("keeps the turn out of the queue until the desktop confirms every file and permits same-ID retry", async () => {
    const device = { deviceId: randomUUID(), mode: "auto" as const, platform: "linux" as const,
      name: "PC", folder: "/home/pc/Project" };
    const hub = new DeviceHub(env.db.db, env.services.access);
    vi.spyOn(hub, "connection").mockReturnValue(testConnection(device.deviceId, env.user.id));
    chat = new BotChatService({ devices: hub, services: env.services, api: env.bot.api,
      repository: new ConversationRepository(env.db.db, env.repos) });
    const { id } = await chat.createThread(env.user.id, "On PC", device);
    const accept = vi.spyOn(env.services.turnCoordinator, "accept");
    const secondWrite = deferred<void>();
    const started = deferred<void>();
    const claim = {
      files: ["one", "two"].map(name => {
        const session = randomUUID();
        return { session, name, path: uploadPath(id, session, name), type: "text/plain", size: 3 };
      }),
      publish: vi.fn(async () => {}).mockImplementationOnce(() => { started.resolve(); return secondWrite.promise; }),
      release: vi.fn(),
    };
    const request = { text: "Inspect both", requestId: randomUUID(), claimUploads: vi.fn(async () => claim) };
    const send = () => chat.send(env.user.id, id, request);
    const failed = expect(send()).rejects.toThrow("Disk full");
    await started.promise;
    const acceptedEarly = accept.mock.calls.length;
    secondWrite.reject(new Error("Disk full"));
    await failed;
    expect(acceptedEarly).toBe(0);
    expect(await env.repos.turnRuns.webRequest(env.user.id, id, request.requestId)).toBeFalsy();
    expect(await env.db.db.query(sql`select id from messages where thread_id = ${id}`)).toEqual([]);
    const rows = () => env.db.db.query(sql`select id from files where thread_id = ${id} order by id`);
    const staged = await rows();
    expect(staged).toHaveLength(2);
    accept.mockRejectedValueOnce(new Error("Transaction rolled back"));
    await expect(send()).rejects.toThrow("Transaction rolled back");
    expect(claim.release).toHaveBeenLastCalledWith(false);
    expect(await rows()).toEqual(staged);
    const sent = await send();
    expect(await rows()).toEqual(staged);
    expect((await send()).messageId).toBe(sent.messageId);
    expect(await env.repos.files.listForMessage(sent.messageId)).toHaveLength(2);
    const context = await pairedInput((await env.repos.messages.get(sent.messageId))!, device);
    for (const file of claim.files) expect(context).toContain(JSON.stringify(`${device.folder}/${file.path}`));
    expect((await chat.history(env.user.id, id)).messages[0]).toMatchObject({ id: sent.messageId, text: request.text });
    expect(accept).toHaveBeenCalledTimes(2);
    expect(claim.publish).toHaveBeenCalledTimes(3);
    expect(claim.release).toHaveBeenCalledTimes(3);
  });

  it("accepts metadata-only computer attachments without a server file, index, Telegram mirror, or byte fallback", async () => {
    const device = { deviceId: randomUUID(), mode: "auto" as const, platform: "linux" as const,
      name: "PC", folder: "/home/pc/Project" };
    const hub = new DeviceHub(env.db.db, env.services.access);
    vi.spyOn(hub, "connection").mockReturnValue(testConnection(device.deviceId, env.user.id));
    chat = new BotChatService({ devices: hub, services: env.services, api: env.bot.api,
      repository: new ConversationRepository(env.db.db, env.repos) });
    const thread = await chat.createThread(env.user.id, "On PC", device);
    const plain = new File(["private"], "note.txt", { type: "text/plain" });
    const bytes = vi.spyOn(plain, "arrayBuffer");
    await expect(chat.send(env.user.id, thread.id, { text: "", requestId: randomUUID(), files: [plain] }))
      .rejects.toThrow("Wrong upload destination");
    expect(bytes).not.toHaveBeenCalled();
    const session = randomUUID();
    const claim = {
      files: [{ session, name: "note.txt", type: "text/plain", size: 7, path: uploadPath(thread.id, session, "note.txt") }],
      publish: vi.fn(async () => {}), release: vi.fn(),
    };
    const request = { text: "", requestId: randomUUID(), claimUploads: vi.fn(async () => claim) };
    const persist = vi.spyOn(env.services.fileResolver, "persistFile");
    const resolve = vi.spyOn(env.services.fileResolver, "resolveFile");
    const sent = await chat.send(env.user.id, thread.id, request);
    expect((await chat.send(env.user.id, thread.id, request)).messageId).toBe(sent.messageId);
    expect(persist).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    const files = await env.repos.files.listForMessage(sent.messageId);
    expect(files).toHaveLength(1);
    const row = files[0]!;
    expect(row).toMatchObject({ name: "note.txt", size: 7, extraction_status: "source_only", content_sha256: null, content_md: null });
    const saved = (await env.repos.messages.get(sent.messageId))!;
    expect(saved.text_plain).toContain("Use materialize_chat_files for the path.");
    expect(saved.text_plain).not.toContain(session);
    expect(saved.content_json).not.toContain(device.folder);
    const context = await pairedInput(saved, device);
    expect(context).toContain(`[[chat-file:${row.id}]]`);
    expect(context).toContain(JSON.stringify(`${device.folder}/${claim.files[0]!.path}`));
    expect(context).not.toMatch(/materialize_chat_files|view_image/);
    expect((await chat.history(env.user.id, thread.id)).messages[0]).toMatchObject({
      id: sent.messageId, text: "", attachments: [{ id: row.id, name: "note.txt" }],
    });
    expect(request.claimUploads).toHaveBeenCalledOnce();
    expect(claim.publish).toHaveBeenCalledOnce();
    expect(claim.release).toHaveBeenCalledOnce();
    expect(await computerFilePath(env.repos.files, row, device)).toBe(claim.files[0]!.path);
    await expect(computerFilePath(env.repos.files, row, { ...device, folder: "/home/elsewhere" })).rejects.toThrow("original location");
    await expect(env.services.fileResolver.resolveFile(row)).rejects.toThrow("only available on the computer");
    await expect(env.services.fileResolver.persistFile(row, Buffer.from("private"))).rejects.toThrow("cannot be persisted");
    expect(calls.filter(call => ["sendDocument", "sendPhoto", "createForumTopic"].includes(call.method))).toHaveLength(0);
    hub.close();
  });

  it("lets the owner submit paired questions once while leaving cloud cards closed", async () => {
    env.config.CODEX_QUESTIONS_ENABLED = false;
    const device = { deviceId: randomUUID(), mode: "auto" as const, platform: "linux" as const, name: "PC", folder: "/work" };
    const hub = new DeviceHub(env.db.db, env.services.access);
    const connection = vi.spyOn(hub, "connection").mockReturnValue(testConnection(device.deviceId, env.user.id));
    chat = new BotChatService({ devices: hub, services: env.services, api: env.bot.api,
      repository: new ConversationRepository(env.db.db, env.repos) });
    const items = [{ title: "Choose multiple", multiple: true, choices: [{ label: "Red, dark" }, { label: "Blue" }] }];
    for (const paired of [false, true]) {
      const { id } = await chat.createThread(env.user.id, "Forms", paired ? device : undefined);
      const question = await env.repos.messages.insert({ threadId: id, role: "assistant", kind: "question",
        textPlain: "Choose multiple", content: { question: { items, async: true } } });
      const history = await chat.history(env.user.id, id);
      const input = { requestId: randomUUID(), text: "Red, dark, Blue", questionId: question.id, questionAnswers: ["Red, dark", "Blue"] };
      if (!paired) {
        expect(history.messages[0].questionItems).toBeUndefined();
        await expect(chat.send(env.user.id, id, input)).rejects.toThrow("closed");
        continue;
      }
      expect(history.messages[0]).toMatchObject({ questionId: question.id, questionItems: items, questionAsync: true });
      connection.mockImplementationOnce(() => { throw new DeviceError("offline"); });
      await expect(chat.send(env.user.id, id, input)).rejects.toBeInstanceOf(DeviceError);
      expect((await chat.history(env.user.id, id)).messages[0]?.questionId).toBe(question.id);
      const sent = await chat.send(env.user.id, id, input);
      expect((await chat.send(env.user.id, id, input)).messageId).toBe(sent.messageId);
      expect(JSON.parse((await env.repos.messages.get(sent.messageId))!.content_json).questionAnswers).toEqual(input.questionAnswers);
      await expect(chat.send(env.user.id, id, { ...input, requestId: randomUUID() })).rejects.toMatchObject({
        status: 409, headers: { "X-Chat-Action-Closed": "1" },
      });
    }
    hub.close();
  });

  it("gives view_image the exact published Windows upload path without another desktop request", async () => {
    const device = { deviceId: randomUUID(), mode: "auto" as const, platform: "windows" as const,
      name: "PC", folder: "D:\\Работа\\My project" };
    const hub = new DeviceHub(env.db.db, env.services.access);
    const client = testConnection(device.deviceId, env.user.id);
    const remote = vi.spyOn(client, "request");
    vi.spyOn(hub, "connection").mockReturnValue(client);
    chat = new BotChatService({ devices: hub, services: env.services, api: env.bot.api,
      repository: new ConversationRepository(env.db.db, env.repos) });
    const { id } = await chat.createThread(env.user.id, "On PC", device);
    const session = randomUUID();
    const name = 'фото "1" [A].png';
    const path = uploadPath(id, session, name);
    const claim = { files: [{ session, name, path, size: 793755, type: "image/png" }],
      publish: vi.fn(async () => {}), release: vi.fn() };
    const text = `Заполни эту дыру землёй\n\nLiteral [[chat-file:${randomUUID()}]]`;
    const sent = await chat.send(env.user.id, id, { requestId: randomUUID(), text, claimUploads: async () => claim });
    const [image] = await env.repos.files.listForMessage(sent.messageId);
    const saved = (await env.repos.messages.get(sent.messageId))!;
    const context = await pairedInput(saved, device);
    expect(await pairedInput(saved, device, true)).toBe(context);
    expect(context).toContain(`${text}\n\n[[chat-file:${image!.id}]]`);
    expect(context).toContain(JSON.stringify(`${device.folder}\\.karilaa-files\\${id}\\${session}-фото _1_ [A].png`));
    expect(context).toContain("view_image");
    expect(context).not.toContain("materialize_chat_files");
    expect(remote).not.toHaveBeenCalled();
    expect(claim.publish).toHaveBeenCalledOnce();
    const visible = (await chat.history(env.user.id, id)).messages[0];
    expect(visible).toMatchObject({
      id: sent.messageId, text, attachments: [{ id: image!.id, name, kind: "image" }],
    });
    expect(JSON.stringify(visible)).not.toContain(session);
    expect((await chat.threads(env.user.id, 0, session)).items).toHaveLength(0);
    const payload = JSON.parse(saved.content_json);
    const legacy = JSON.stringify({ webText: text, files: [{ id: image!.id, name }] });
    const invalid = JSON.stringify({ ...payload, files: [{ ...payload.files[0], uploadSession: "../outside" }] });
    for (const content_json of [legacy, invalid, "{"]) {
      expect(await pairedInput({ ...saved, content_json }, device, true)).toBe(saved.text_plain);
    }
    expect(await pairedInput(saved, { ...device, deviceId: randomUUID() })).toBe(saved.text_plain);
    expect(await pairedInput(saved, { ...device, folder: "D:\\Elsewhere" })).toBe(saved.text_plain);
    expect(await pairedInput(saved, device, true, randomUUID())).toBe(saved.text_plain);
    hub.close();
  });

  it("creates and uses website conversations when Telegram topic creation fails", async () => {
    env.bot.api.config.use((previous, method, payload, signal) => {
      if (method === "createForumTopic") throw new Error("Telegram unavailable");
      return previous(method, payload, signal);
    });
    const thread = await chat.createThread(env.user.id, "Website only");
    expect(thread.topicId).toBeNull();
    const sent = await chat.send(env.user.id, thread.id, { text: "Keep working", requestId: randomUUID() });
    expect((await env.repos.turnRuns.get(sent.turnId))?.status).toBe("succeeded");
    expect((await chat.history(env.user.id, thread.id)).messages.map(message => message.text))
      .toEqual(["Keep working", "Echo: Keep working"]);
    const general = await env.repos.threads.activeForUserTopic(env.user.id, null);
    expect(general.id).not.toBe(thread.id);
  });

  it("creates a linked web thread, mirrors user and assistant quietly, and continues it from Telegram", async () => {
    const thread = await chat.createThread(env.user.id, "A shared conversation");
    expect(thread).toMatchObject({ origin: "web", title: "A shared conversation" });
    expect(thread.topicId).toBeGreaterThan(1);
    expect(env.bot.server.chatState.get(env.chat.id)?.forumTopics.has(thread.topicId!)).toBe(true);
    const sent = await chat.send(env.user.id, thread.id, { text: "Hello from the website", requestId: randomUUID() });
    const history = await chat.history(env.user.id, thread.id);
    expect(history.messages.map(message => [message.role, message.text])).toEqual([
      ["user", "Hello from the website"], ["assistant", "Echo: Hello from the website"],
    ]);
    expect((await env.repos.turnRuns.get(sent.turnId))?.status).toBe("succeeded");
    const outbound = calls.filter(call => ["sendMessage", "sendRichMessage"].includes(call.method));
    expect(outbound.length).toBeGreaterThanOrEqual(2);
    for (const call of outbound) expect(call.payload).toMatchObject({ disable_notification: true, message_thread_id: thread.topicId });
    expect(JSON.stringify(outbound)).toContain("🌐 Hello from the website");
    const echoed = await env.repos.messages.get(sent.messageId);
    expect(echoed?.tg_message_id).toBeGreaterThan(0);
    expect(outbound[0]?.payload).toMatchObject({ parse_mode: "HTML", text: "🌐 Hello from the website" });
    expect(outbound[0]?.payload).not.toHaveProperty("reply_parameters");
    for (const call of outbound.slice(1)) expect(call.payload).toMatchObject({ reply_parameters: { message_id: echoed?.tg_message_id, allow_sending_without_reply: true } });

    calls.length = 0;
    await env.bot.sendMessage(env.user, env.chat, "Continue on Telegram", { messageThreadId: thread.topicId! });
    const continued = await chat.history(env.user.id, thread.id);
    expect(continued.messages.map(message => message.text)).toContain("Continue on Telegram");
    expect(continued.thread.origin).toBe("web");
    const telegramCalls = calls.filter(call => ["sendMessage", "sendRichMessage"].includes(call.method));
    expect(telegramCalls.length).toBeGreaterThan(0);
    for (const call of telegramCalls) expect(call.payload).not.toHaveProperty("reply_parameters");
  });

  it("sends every bot message without a notification sound", async () => {
    // The emulator records calls innermost, after the bot's own transformers, so this is what Telegram receives.
    await env.bot.sendMessage(env.user, env.chat, "A question asked in Telegram");
    const replies = env.bot.getApiCalls().filter(call => ["sendMessage", "sendRichMessage"].includes(call.method));
    expect(replies.length).toBeGreaterThan(0);
    for (const call of replies) expect(call.payload).toMatchObject({ disable_notification: true });
    for (const call of env.bot.getApiCalls().filter(call => call.method === "sendChatAction")) expect(call.payload).not.toHaveProperty("disable_notification");
  });

  it("disables link previews on every part of the website echo only", async () => {
    const thread = await chat.createThread(env.user.id, "Links");
    const first = "https://example.com/one ".padEnd(1800, "x");
    const second = " https://example.com/two";
    await chat.send(env.user.id, thread.id, { text: first + second, requestId: randomUUID() });
    const outbound = calls.filter(call => ["sendMessage", "sendRichMessage"].includes(call.method));
    expect(outbound[0]?.payload).toMatchObject({ text: `🌐 ${first}`, link_preview_options: { is_disabled: true } });
    expect(outbound[1]?.payload).toMatchObject({ text: second, link_preview_options: { is_disabled: true } });
    expect(outbound.length).toBeGreaterThan(2);
    for (const reply of outbound.slice(2)) expect(reply.payload).not.toHaveProperty("link_preview_options");
  });

  it("escapes and localizes quoted web input without changing its saved text", async () => {
    await chat.updateSettings(env.user.id, { language: "ru" });
    const thread = await chat.createThread(env.user.id, "Разговор");
    const text = "<b>не разметка</b> & привет 👋";
    const sent = await chat.send(env.user.id, thread.id, { text, requestId: randomUUID() });
    const echo = calls.find(call => call.method === "sendMessage");
    expect(echo?.payload).toMatchObject({ parse_mode: "HTML", text: "🌐 &lt;b&gt;не разметка&lt;/b&gt; &amp; привет 👋" });
    expect((await env.repos.messages.get(sent.messageId))?.text_plain).toBe(text);
  });

  it("searches titles and visible inherited messages with Unicode and literal wildcards", async () => {
    const parent = await chat.createThread(env.user.id, "Привет мир");
    const first = await chat.send(env.user.id, parent.id, { text: "unique 100%_literal", requestId: randomUUID() });
    const reply = (await env.repos.messages.latest(parent.id))!;
    expect(reply.role).toBe("assistant");
    expect(reply.id).toBeGreaterThan(first.messageId);
    await env.repos.messages.setCodexTurnId(reply.id, "search-checkpoint");
    const fork = await chat.fork(env.user.id, parent.id, reply.id);
    await chat.send(env.user.id, parent.id, { text: "later-private-in-parent", requestId: randomUUID() });
    const nested = await env.repos.threads.create({ userId: env.user.id, title: "Nested", topicId: null, parentThreadId: fork.id, forkPointMessageId: reply.id });
    await env.repos.users.ensure({ tgId: 2345 });
    const foreign = await env.repos.threads.create({ userId: 2345, title: "unique 100%_literal", topicId: null });
    expect((await chat.threads(env.user.id, 0, "ПРИВЕТ")).items.map(item => item.id)).toContain(parent.id);
    const listed = (await chat.threads(env.user.id, 0)).items;
    expect(listed.find(t => t.id === parent.id)?.preview).toBe("Echo: later-private-in-parent");
    expect(listed.find(t => t.id === fork.id)?.preview).not.toContain("later-private-in-parent");
    const matching = (await chat.threads(env.user.id, 0, "100%_literal")).items.map(item => item.id);
    expect(matching).toEqual(expect.arrayContaining([parent.id, fork.id, nested.id]));
    expect(matching).not.toContain(foreign.id);
    expect((await chat.threads(env.user.id, 0, "later-private-in-parent")).items.map(item => item.id)).toEqual([parent.id]);
    expect((await chat.threads(env.user.id, 0, "100%_nonexistent")).items).toEqual([]);
  });

  it("deduplicates simultaneous web retries and preserves Telegram thread origin", async () => {
    const thread = (await chat.threads(env.user.id, 0)).items[0]!;
    expect(thread.origin).toBe("telegram");
    const input = { text: "Once only", requestId: randomUUID() };
    const [a, b] = await Promise.all([chat.send(env.user.id, thread.id, input), chat.send(env.user.id, thread.id, input)]);
    const retry = await chat.send(env.user.id, thread.id, input);
    expect(a).toEqual(b);
    expect(retry.turnId).toBe(a.turnId);
    expect((await chat.history(env.user.id, thread.id)).messages).toHaveLength(2);
    expect((await chat.history(env.user.id, thread.id)).thread.origin).toBe("telegram");
    expect((await env.repos.turnRuns.get(a.turnId))?.origin).toBe("web");
    expect(await env.db.db.query(sql`select * from turn_run_sources`)).toHaveLength(0);
  });

  it("falls back quietly when a linked Telegram topic was deleted", async () => {
    const thread = await chat.createThread(env.user.id, "Deleted topic");
    env.bot.api.config.use((previous, method, payload, signal) => {
      if (method.startsWith("send") && "message_thread_id" in payload && payload.message_thread_id === thread.topicId) {
        throw new GrammyError("deleted topic", { ok: false, error_code: 400, description: "Bad Request: message thread not found" }, method, payload);
      }
      return previous(method, payload, signal);
    });
    const sent = await chat.send(env.user.id, thread.id, { text: "Still answer https://example.com", requestId: randomUUID(),
      files: [new File(["available"], "note.txt", { type: "text/plain" })] });
    const history = await chat.history(env.user.id, thread.id);
    expect(history.messages).toHaveLength(2);
    expect(history.messages[0]?.telegramSyncFailed).toBeUndefined();
    expect((await env.repos.turnRuns.get(sent.turnId))?.status).toBe("succeeded");
    const outbound = calls.filter(call => ["sendMessage", "sendDocument", "sendRichMessage"].includes(call.method));
    expect(outbound[0]?.payload).toMatchObject({ text: expect.stringContaining("https://example.com"), link_preview_options: { is_disabled: true } });
    expect(outbound.some(call => call.method === "sendDocument")).toBe(true);
    for (const call of outbound) {
      expect(call.payload).toMatchObject({ disable_notification: true });
      expect(call.payload).not.toHaveProperty("message_thread_id");
    }
  });

  it("keeps website replies available when Telegram rejects all mirrors", async () => {
    const thread = await chat.createThread(env.user.id, "Blocked bot");
    env.bot.api.config.use((previous, method, payload, signal) => {
      if (["sendMessage", "sendRichMessage"].includes(method)) {
        throw new GrammyError("blocked", { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, method, payload);
      }
      return previous(method, payload, signal);
    });
    const input = { text: "Answer on the website", requestId: randomUUID() };
    const sent = await chat.send(env.user.id, thread.id, input);
    const history = await chat.history(env.user.id, thread.id);
    expect(history.messages.map(message => message.text)).toEqual(["Answer on the website", "Echo: Answer on the website"]);
    expect(history.messages[0]?.telegramSyncFailed).toBe(true);
    expect(history.thread.activity).toBeNull();
    expect((await chat.send(env.user.id, thread.id, input)).turnId).toBe(sent.turnId);
    expect((await chat.history(env.user.id, thread.id)).messages).toHaveLength(2);
  });

  it("shares the Ukrainian interface language between Telegram and the website", async () => {
    const picker = await env.bot.sendCommand(env.user, env.chat, "/lang");
    expect(picker.getInlineButtonByData("lang:uk")?.text).toBe("Українська");
    const changed = await env.bot.clickButton(env.user, env.chat, "lang:uk", picker.messages.at(-1)!);
    expect(changed.text ?? changed.editedText).toContain("українську");
    expect(JSON.stringify(changed.getLastApiCall("setMyCommands")?.payload)).toContain("Змінити мову");
    expect((await chat.settings(env.user.id)).language).toBe("uk");
    await chat.updateSettings(env.user.id, { language: "en" });
    await chat.updateSettings(env.user.id, { language: "uk" });
    expect((await env.bot.sendCommand(env.user, env.chat, "/stream")).text).toContain("вимкнено");
  });

  it("opts cloud chats into grouped progress independently of reply streaming", async () => {
    expect((await chat.settings(env.user.id)).cloudActivity).toBe(false);
    await chat.updateSettings(env.user.id, { cloudActivity: true });
    expect(await chat.updateSettings(env.user.id, { streaming: false })).toMatchObject({ cloudActivity: true, streaming: false });
    expect(await chat.updateSettings(env.user.id, { cloudActivity: false })).toMatchObject({ cloudActivity: false, streaming: false });
  });

  it("shares settings and paginated memory with Telegram without exposing another user", async () => {
    await chat.updateSettings(env.user.id, { language: "ru", timeZone: "europe/moscow", streaming: false, memoryEnabled: false });
    expect(await env.repos.users.get(env.user.id)).toMatchObject({ lang: "ru", tz_name: "Europe/Moscow", tz_offset_min: 180, stream_mode: 0, memory_enabled: 0 });
    expect(await chat.settings(env.user.id)).toMatchObject({ timeZone: "Europe/Moscow", timezoneOffsetMinutes: 180 });
    await expect(chat.updateSettings(env.user.id, { timeZone: "Mars/Olympus_Mons" })).rejects.toMatchObject({ status: 400 });
    await env.bot.sendCommand(env.user, env.chat, "/stream");
    expect((await chat.settings(env.user.id)).streaming).toBe(true);
    // A Telegram offset replaces the name; the website shows it until a zone is picked.
    await env.repos.users.setTimezone(env.user.id, -300);
    expect(await chat.settings(env.user.id)).toMatchObject({ timeZone: null, timezoneOffsetMinutes: -300 });
    await chat.updateSettings(env.user.id, { timeZone: null });
    expect(await chat.settings(env.user.id)).toMatchObject({ timeZone: null, timezoneOffsetMinutes: null });
    const store = new DatabaseMemoryStore(env.db.db, env.user.id);
    await chat.updateSettings(env.user.id, { memoryEnabled: true });
    await store.initialize();
    await store.append([["2026-10-22", "Prefers short replies"]]);
    await chat.updateSettings(env.user.id, { memoryEnabled: false });
    expect(await chat.memories(env.user.id, 0)).toMatchObject({ enabled: false, total: 1, items: [{ text: "Prefers short replies" }] });
    const thread = (await chat.threads(env.user.id, 0)).items[0]!;
    await expect(chat.history(2345, thread.id)).rejects.toThrow();
    await expect(chat.send(2345, thread.id, { text: "intrusion", requestId: randomUUID() })).rejects.toThrow();
    await expect(chat.stop(2345, thread.id)).rejects.toThrow();
    await expect(chat.fork(2345, thread.id)).rejects.toThrow();
  });

  it("presents the same image and user caption from both clients in a shared chat", async () => {
    const name = "sample [1].png";
    const text = "Compare these photos";
    await env.bot.sendDocument(env.user, env.chat, {
      fileName: name, mimeType: "image/png", content: TEST_PNG,
    }, { caption: text });
    const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
    await chat.send(env.user.id, thread.id, { text, requestId: randomUUID(),
      files: [new File([new Uint8Array(TEST_PNG)], name, { type: "image/png" })] });

    const rows = (await env.repos.messages.listThread(thread.id)).filter(row => row.role === "user");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const [file] = await env.repos.files.listForMessage(row.id);
      expect(file).toMatchObject({ type: "image", name, mime_type: "image/png", summary: null });
      expect(row.kind).toBe("image");
      expect(row.text_plain).toBe(`${text}\n\n[[chat-file:${file!.id}]] [image #${file!.id}: ${name}]`);
      expect(JSON.parse(row.content_json)).toMatchObject({
        text: row.text_plain, caption: text, files: [{ id: file!.id, type: "image", name, inline: true }],
      });
    }
    const history = await chat.history(env.user.id, thread.id);
    const visible = history.messages.filter(row => row.role === "user");
    expect(visible).toHaveLength(2);
    for (const row of visible) {
      expect(row.text).toBe(text);
      expect(row.attachments[0]?.description).toBeNull();
    }
  });

  it("retains upload bytes and echoes attachments through the same durable turn", async () => {
    const thread = await chat.createThread(env.user.id, "Files");
    const sent = await chat.send(env.user.id, thread.id, { text: "Read this", requestId: randomUUID(),
      files: [new File(["a,b\n1,2\n"], "data.csv", { type: "text/csv" })] });
    const history = await chat.history(env.user.id, thread.id);
    expect(history.messages[0]?.attachments).toMatchObject([{ name: "data.csv", mimeType: "text/csv" }]);
    const file = await env.repos.files.get(history.messages[0]!.attachments[0]!.id);
    expect(file?.message_id).toBe(sent.messageId);
    const local = (await env.repos.files.listSources(file!.id)).find(source => source.transport === "local");
    expect(local).toBeDefined();
    const resolved = await env.services.fileResolver.resolveFile(file!);
    expect(resolved.bytes.toString()).toBe("a,b\n1,2\n");
    expect(calls.find(call => call.method === "sendDocument")?.payload).toMatchObject({ disable_notification: true, message_thread_id: thread.topicId });
    expect((await env.repos.turnRuns.get(sent.turnId))?.status).toBe("succeeded");
  });

  it("enforces persistent upload quotas before reading bytes and permits idempotent retries", async () => {
    env.config.WEB_UPLOAD_USER_MAX_BYTES = 10;
    const thread = await chat.createThread(env.user.id, "Quota");
    const input = { text: "", requestId: randomUUID(), files: [new File(["12345678"], "quota.bin")] };
    const sent = await chat.send(env.user.id, thread.id, input);
    expect(await chat.send(env.user.id, thread.id, input)).toEqual(sent);
    let read = false;
    await expect(chat.send(env.user.id, thread.id, { text: "", requestId: randomUUID(), files: [{ name: "over.bin", size: 3, type: "", async arrayBuffer() { read = true; return new ArrayBuffer(3); } }] }))
      .rejects.toMatchObject({ status: 413 });
    expect(read).toBe(false);
    expect(await env.db.db.query(sql`select * from web_upload_reservations`)).toEqual([]);
  });

  it("counts prepared uploads once when service instances overlap at the quota", async () => {
    env.config.WEB_UPLOAD_USER_MAX_BYTES = 10;
    const other = new BotChatService({ services: env.services,
      repository: new ConversationRepository(env.db.db, env.repos, 999), api: env.bot.api });
    const first = await chat.createThread(env.user.id, "First upload");
    const second = await other.createThread(env.user.id, "Second upload");
    const prepared = deferred<void>();
    const resume = deferred<void>();
    const persist = env.services.fileResolver.persistFile.bind(env.services.fileResolver);
    const stalled = vi.spyOn(env.services.fileResolver, "persistFile").mockImplementationOnce(async (...args) => {
      prepared.resolve();
      await resume.promise;
      return persist(...args);
    });
    const pending = chat.send(env.user.id, first.id, { text: "", requestId: randomUUID(), files: [new File(["12345678"], "first.bin")] });
    await prepared.promise;
    try {
      await other.send(env.user.id, second.id, { text: "", requestId: randomUUID(), files: [new File(["12"], "second.bin")] });
      expect(await env.db.db.query(sql`select sum(size) as bytes from files where requires_message = 1`)).toEqual([{ bytes: 10 }]);
    } finally { resume.resolve(); await pending; stalled.mockRestore(); }
  });

  it("frees quota abandoned by a crashed upload when the user tries again", async () => {
    env.config.WEB_UPLOAD_USER_MAX_BYTES = 10;
    const recovery = new UploadRecovery({ db: env.db.db, config: env.config, revokeFile: id => env.services.fileResolver.revokeLocalFile(id) });
    const recovering = new BotChatService({ services: env.services, uploadRecovery: recovery,
      repository: new ConversationRepository(env.db.db, env.repos, 999), api: env.bot.api });
    const thread = await chat.createThread(env.user.id, "Crash");
    // A request that died after preparing its file and writing the bytes: no finally block ever ran.
    const dead = await new UploadBudget(env.db.db, env.config).reserve(env.user.id, 8);
    const abandoned = await dead.prepareFile(8, async (repo, own) => {
      const file = await repo.insertFile({ userId: env.user.id, threadId: thread.id, requireMessage: true, type: "other",
        name: "dead.bin", size: 8, isInline: false });
      await own(file.id);
      return file;
    });
    dead.abandon();
    await env.services.fileResolver.persistFile((await env.repos.files.get(abandoned.id))!, Buffer.from("12345678"));
    await env.db.db.execute(sql`update web_upload_reservations set expires_at = 0`);
    const files = () => storedBytes();

    // Without recovery the invisible file keeps counting forever.
    await expect(chat.send(env.user.id, thread.id, { text: "", requestId: randomUUID(), files: [new File(["123"], "retry.bin")] }))
      .rejects.toMatchObject({ status: 413 });
    expect(await files()).toEqual([abandoned.id]);

    const sent = await recovering.send(env.user.id, thread.id, { text: "", requestId: randomUUID(), files: [new File(["123"], "retry.bin")] });
    expect(sent.messageId).toBeGreaterThan(0);
    expect(await env.repos.files.get(abandoned.id)).toBeUndefined();
    expect(await files()).toHaveLength(1);
    expect(await files()).not.toContain(abandoned.id);
  });

  it("stops a request whose lease was reclaimed while it wrote, leaving no files, bytes or message", async () => {
    const recovery = new UploadRecovery({ db: env.db.db, config: env.config, revokeFile: id => env.services.fileResolver.revokeLocalFile(id) });
    const thread = await chat.createThread(env.user.id, "Lost lease");
    const written = deferred<void>();
    const resume = deferred<void>();
    const persist = env.services.fileResolver.persistFile.bind(env.services.fileResolver);
    const stalled = vi.spyOn(env.services.fileResolver, "persistFile").mockImplementationOnce(async (...args) => {
      written.resolve();
      await resume.promise;
      return persist(...args);
    });
    const pending = chat.send(env.user.id, thread.id, { text: "", requestId: randomUUID(), files: [new File(["12345678"], "slow.bin")] });
    const outcome = expect(pending).rejects.toBeDefined();
    await written.promise;
    // The request stalls past its lease; recovery wins and reclaims what it prepared.
    await env.db.db.execute(sql`update web_upload_reservations set expires_at = 0`);
    await recovery.recover();
    expect(await env.repos.files.listForThreads([thread.id])).toEqual([]);
    resume.resolve();
    await outcome;
    stalled.mockRestore();

    expect(await env.repos.files.listForThreads([thread.id])).toEqual([]);
    expect((await chat.history(env.user.id, thread.id)).messages).toEqual([]);
    // The reclaimed key is fenced against publication; no bytes exist.
    expect(await storedBytes()).toEqual([]);
    for (const table of ["web_upload_items", "web_upload_cleanup"]) expect(await env.db.db.query(sql.raw(`select * from ${table}`)), table).toEqual([]);
  });

  /** Stored bytes, ignoring the identity marker and the fences that reclaimed keys leave behind. */
  async function storedBytes() {
    const entries = (await readdir(env.config.FILE_STORAGE_PATH)).filter(entry => !entry.startsWith("."));
    return (await Promise.all(entries.map(async entry => (await stat(join(env.config.FILE_STORAGE_PATH, entry))).isFile() ? entry : undefined))).filter(Boolean);
  }

  /**
   * The request is paused inside persistFile, recovery reclaims its upload, and then the request resumes and
   * publishes. `faults` break recovery's revocation, the request's own cleanup and the cleanup record insert.
   */
  async function reclaimedWhileWriting(faults: { recoveryRevokeFails?: boolean; requestRevokeFails?: "first" | "always"; refuseRecording?: boolean } = {}) {
    let healthyRecovery = !faults.recoveryRevokeFails;
    const recoveryOptions = () => ({ db: env.db.db, config: env.config,
      revokeFile: async (id: string) => { if (!healthyRecovery) throw new Error("EIO: recovery"); await env.services.fileResolver.revokeLocalFile(id); } });
    const recovery = new UploadRecovery(recoveryOptions());
    const thread = await chat.createThread(env.user.id, "Orphan");
    const written = deferred<void>();
    const resume = deferred<void>();
    const persist = env.services.fileResolver.persistFile.bind(env.services.fileResolver);
    vi.spyOn(env.services.fileResolver, "persistFile").mockImplementationOnce(async (...args) => {
      written.resolve();
      await resume.promise;
      return persist(...args);
    });
    const revoke = env.services.fileResolver.revokeLocalFile.bind(env.services.fileResolver);
    let attempts = 0;
    let requestFaults = false;
    vi.spyOn(env.services.fileResolver, "revokeLocalFile").mockImplementation(async id => {
      if (requestFaults && (faults.requestRevokeFails === "always" || (faults.requestRevokeFails === "first" && ++attempts === 1))) throw new Error("EIO: request");
      return revoke(id);
    });
    const pending = chat.send(env.user.id, thread.id, { text: "", requestId: randomUUID(), files: [new File(["12345678"], "orphan.bin")] });
    const outcome = expect(pending).rejects.toBeDefined();
    await written.promise;
    await env.db.db.execute(sql`update web_upload_reservations set expires_at = 0`);
    await recovery.recover();
    expect(await env.db.db.query(sql`select * from web_upload_items`)).toEqual([]);
    requestFaults = true;
    if (faults.refuseRecording) {
      await env.db.db.execute(sql`create trigger refuse_cleanup before insert on web_upload_cleanup begin select raise(abort, 'database unavailable'); end`);
    }
    resume.resolve();
    await outcome;
    const regularFiles = storedBytes;
    /** Faults clear, a new process starts, and recovery runs to completion. */
    const afterFaultsClear = async () => {
      requestFaults = false;
      healthyRecovery = true;
      await env.db.db.execute(sql`drop trigger if exists refuse_cleanup`);
      await env.db.db.execute(sql`update web_upload_cleanup set next_attempt_at = 0`);
      await new UploadRecovery(recoveryOptions()).drain();
    };
    return { regularFiles, afterFaultsClear };
  }
  const ledger = async () => Promise.all(["web_upload_items", "web_upload_cleanup", "web_upload_reservations"].map(table => env.db.db.query(sql.raw(`select * from ${table}`))));

  it("cannot be made to publish by a request that resumes after recovery reclaimed its upload", async () => {
    const { regularFiles } = await reclaimedWhileWriting();
    expect(await regularFiles()).toEqual([]);
    expect(await ledger()).toEqual([[], [], []]);
  });

  it("keeps a transient cleanup failure of the resumed request owed and clears it in a fresh recovery", async () => {
    const { regularFiles, afterFaultsClear } = await reclaimedWhileWriting({ requestRevokeFails: "first" });
    expect(await regularFiles()).toEqual([]);
    expect(await env.db.db.query(sql`select kind from web_upload_cleanup`)).toEqual([{ kind: "file" }]);
    await afterFaultsClear();
    expect(await regularFiles()).toEqual([]);
    expect(await ledger()).toEqual([[], [], []]);
  });

  it("cannot lose an orphan when its cleanup record insert, the request's removal and recovery's revocation all fail", async () => {
    const error = vi.spyOn(env.services.logger, "error");
    // Recovery could not revoke yet, so the writer's bytes do get published; the debt recovery recorded must survive.
    const { regularFiles, afterFaultsClear } = await reclaimedWhileWriting({ recoveryRevokeFails: true, requestRevokeFails: "always", refuseRecording: true });
    const orphan = await regularFiles();
    expect(orphan).toHaveLength(1);
    expect(error).toHaveBeenCalledWith("upload file removal failed and could not be recorded for retry", expect.objectContaining({ fileId: orphan[0] }));
    expect(await env.db.db.query(sql`select kind, target from web_upload_cleanup`)).toEqual([{ kind: "file", target: orphan[0] }]);
    await afterFaultsClear();
    // After the faults clear, a fresh recovery removes the bytes, fences the key and settles the ledger.
    expect(await regularFiles()).toEqual([]);
    expect(await ledger()).toEqual([[], [], []]);
  });

  it("releases failed upload reservations without leaving files or bytes behind", async () => {
    const thread = await chat.createThread(env.user.id, "Failure");
    await expect(chat.send(env.user.id, thread.id, { text: "", requestId: randomUUID(), files: [{ name: "broken.bin", size: 8, type: "", async arrayBuffer() { throw new Error("failed read"); } }] })).rejects.toThrow("failed read");
    expect(await env.repos.files.listForThreads([thread.id])).toEqual([]);
    expect(await env.db.db.query(sql`select * from web_upload_reservations`)).toEqual([]);
  });

  it("forks a visible point without pulling later messages into the new history", async () => {
    const parent = await chat.createThread(env.user.id, "Original");
    const first = await chat.send(env.user.id, parent.id, { text: "First", requestId: randomUUID() });
    const reply = (await env.repos.messages.latest(parent.id))!;
    expect(reply.role).toBe("assistant");
    expect(reply.id).toBeGreaterThan(first.messageId);
    await env.repos.messages.setCodexTurnId(reply.id, "first-user-checkpoint");
    await chat.send(env.user.id, parent.id, { text: "Future", requestId: randomUUID() });
    const fork = await chat.fork(env.user.id, parent.id, reply.id);
    const history = await chat.history(env.user.id, fork.id);
    expect(history.messages.map(message => message.text)).toEqual(["First", "Echo: First"]);
    expect(fork).toMatchObject({ origin: "web", parentThreadId: parent.id, forkPointMessageId: reply.id });
    await expect(chat.fork(env.user.id, parent.id, 999999)).rejects.toThrow();
  });

  it("forks empty chats and rejects explicit points without a model checkpoint", async () => {
    const empty = await chat.createThread(env.user.id, "Empty");
    const fork = await chat.fork(env.user.id, empty.id);
    expect((await chat.history(env.user.id, fork.id)).messages).toEqual([]);
    const sent = await chat.send(env.user.id, empty.id, { text: "No checkpoint in this test runner", requestId: randomUUID() });
    await expect(chat.fork(env.user.id, empty.id, sent.messageId)).rejects.toThrow("no saved model checkpoint");
    const whole = await chat.fork(env.user.id, empty.id);
    expect((await chat.history(env.user.id, whole.id)).messages).toHaveLength(2);
  });

  it("keeps origin and accepted web requests through repeated schema initialization", async () => {
    const thread = await chat.createThread(env.user.id, "Durable");
    const input = { text: "Survives", requestId: randomUUID() };
    const sent = await chat.send(env.user.id, thread.id, input);
    await env.db.initialize();
    expect((await env.repos.threads.get(thread.id))?.origin).toBe("web");
    expect((await chat.send(env.user.id, thread.id, input)).turnId).toBe(sent.turnId);
  });

  it("changes the conditional history tag for every in-place change a poll must deliver", async () => {
    const thread = await chat.createThread(env.user.id, "Mutable history");
    const user = await env.repos.messages.insert({ threadId: thread.id, role: "user", content: { text: "question" }, textPlain: "question" });
    const reply = await env.repos.messages.insert({ threadId: thread.id, role: "assistant", content: { text: "draft answer" }, textPlain: "draft answer" });
    const now = Date.now();
    const action = await env.repos.messages.insert({ threadId: thread.id, role: "system", kind: "system",
      content: { action: { kind: "compaction", status: "running", requestedAt: now, startedAt: now, updatedAt: now } }, textPlain: "Compacting" });
    const tag = async () => conditionalJson(new Request("http://local.invalid"), JSON.stringify(await chat.history(env.user.id, thread.id, undefined, user.id)))
      .headers.get("ETag");
    const seen = new Set<string | null>([await tag()]);
    expect(await tag()).toBe([...seen][0]);
    const changes: Array<() => Promise<unknown>> = [
      () => env.repos.messages.setDeliveryContent({ messageId: reply.id, content: { text: "final answer" }, textPlain: "final answer", tgMessageId: null }),
      () => env.repos.files.insertFile({ userId: env.user.id, threadId: thread.id, messageId: reply.id, type: "txt", name: "late.txt", size: 4, contentMd: "late", isInline: true }),
      () => env.repos.messages.setDeliveryContent({ messageId: action.id, content: { action: { kind: "compaction", status: "succeeded", requestedAt: now,
        startedAt: now, finishedAt: now + 1, updatedAt: now + 1, messagesCompacted: 2 } }, textPlain: "Compacted", tgMessageId: null }),
      () => env.repos.threadReads.markRead(env.user.id, thread.id, reply.id),
    ];
    for (const change of changes) {
      await change();
      const next = await tag();
      expect(seen.has(next)).toBe(false);
      seen.add(next);
    }
  });

  it("exposes a live draft only to the owner and removes it when the answer is persisted", async () => {
    await env.dispose();
    const started = deferred<void>();
    const release = deferred<void>();
    env = await createGrammyEmulator({ privateTopics: true, turnRunner: async input => {
      input.onDraft?.({ text: "Working on the answer", thinking: "Checking the facts" });
      started.resolve();
      await release.promise;
      await sendFinal(input, "Checking the facts", "The completed answer");
    } });
    await env.bot.sendCommand(env.user, env.chat, "/start");
    chat = new BotChatService({ services: env.services,
      repository: new ConversationRepository(env.db.db, env.repos, 999), api: env.bot.api });
    const thread = await chat.createThread(env.user.id, "Streaming");
    const send = chat.send(env.user.id, thread.id, { text: "Explain", requestId: randomUUID() });
    try {
      await started.promise;
      expect((await chat.history(env.user.id, thread.id)).draft).toEqual({ text: "Working on the answer", thinking: "Checking the facts" });
      await expect(chat.history(2345, thread.id)).rejects.toThrow();
    } finally { release.resolve(); await send; }
    expect((await chat.history(env.user.id, thread.id)).draft).toBeNull();
    expect((await chat.history(env.user.id, thread.id)).messages.at(-1)?.text).toBe("The completed answer");
  });
});
