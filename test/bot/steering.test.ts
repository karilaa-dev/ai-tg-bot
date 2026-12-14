import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getCurrentSystemPrompt, getCurrentTools, createAssistantMessageEventStream, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { runTurn } from "../../src/ai/agentTurnEngine.js";
import { PiRuntimeManager } from "../../src/pi/runtime.js";
import { BotChatService } from "../../src/web/chat-service.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { deferred } from "../helpers/async.js";
import { createGrammyEmulator } from "../helpers/grammy-emulate.js";
import { TEST_PNG, workspaceRuntime } from "../helpers/workspaceRuntime.js";

it.each(["text", "tool_search", "finish_response", "openui"])("steers a live Pi %s cycle from Telegram and web before a single delivery", async first => {
  const started = deferred<void>();
  const release = deferred<void>();
  const revised = deferred<void>();
  const final = deferred<void>();
  const drafts: string[] = [];
  const draftIds: number[] = [];
  const contexts: TranscriptContext[] = [];
  const workspace = workspaceRuntime();
  workspace.put("/old.txt", Buffer.from("superseded file"));
  const runner = vi.fn<typeof runTurn>(input => runTurn({ ...input, pi }));
  const env = await createGrammyEmulator({ privateTopics: true, turnRunner: runner, awaitTurnProcessingOnAccept: false });
  const { services, config, db, repos, bot, user, chat } = env;
  const pi = new PiRuntimeManager({
    config: { ...config, PI_CODING_AGENT_DIR: join(config.FILE_STORAGE_PATH, "pi"),
      CODEX_AUTH_FILE: join(config.FILE_STORAGE_PATH, "missing.json"), BROWSER_USE_API_KEY: undefined },
    db, repos, logger: services.logger, commandRuntime: workspace,
    providerStreams: { openRouter(model, context) {
      const cycle = contexts.push(structuredClone(context));
      const stream = createAssistantMessageEventStream();
      const interactive = cycle === 3 && first === "openui";
      const tool = interactive || (cycle === 1 && first !== "text" && first !== "openui");
      const reason = tool ? "toolUse" : "stop";
      const text = cycle === 1 ? "Old answer" : cycle === 2 ? "Intermediate draft" : "Revised answer";
      const message: AssistantMessage = {
        role: "assistant", provider: model.provider, api: model.api, model: model.id, timestamp: Date.now(), stopReason: reason,
        content: interactive ? [{ type: "toolCall", id: "call-ui", name: "finish_response", arguments: {
          text, openui: 'root = Stack([Metric("Total","42","Verified count")])', openui_language: "en",
        } }] : tool ? [{ type: "toolCall", id: "call-first", name: first,
          arguments: first === "finish_response" ? { text: "Old answer", files: [{ path: "/old.txt" }] } : { query: "search_thread" } }]
          : [{ type: "text", text }],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      stream.push({ type: "start", partial: { ...message, content: [] } });
      if (cycle === 2 && first === "text") {
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        void revised.promise.then(() => stream.push({ type: "done", reason, message }));
      } else if (cycle <= 2) {
        const delta = cycle === 1 ? "Reviewing the request" : "Applying corrections";
        stream.push({ type: "thinking_delta", contentIndex: 0, delta, partial: message });
        if (cycle === 1) started.resolve();
        void (cycle === 1 ? release : revised).promise.then(() => stream.push({ type: "done", reason, message }));
      } else if (interactive) {
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
        void final.promise.then(() => stream.push({ type: "done", reason, message }));
      } else {
        stream.push({ type: "text_delta", contentIndex: 0, delta: "Revised", partial: message });
        void final.promise.then(() => {
          stream.push({ type: "text_delta", contentIndex: 0, delta: " answer", partial: message });
          stream.push({ type: "done", reason, message });
        });
      }
      return stream;
    } },
  });
  try {
    await bot.sendCommand(user, chat, "/start");
    const web = new BotChatService({ services, repository: new ConversationRepository(db.db, repos, 999), api: bot.api });
    const thread = await web.createThread(user.id, "Steering");
    const sends: string[] = [];
    const methods: string[] = [];
    const edits: { message_id: number; rich_message: { markdown: string }; reply_markup: unknown }[] = [];
    const deleted: number[] = [];
    const cleared: unknown[] = [];
    bot.api.config.use(async (previous, method, payload, signal) => {
      methods.push(method);
      if (method === "sendRichMessageDraft") {
        const draft = payload as { draft_id: number; rich_message: { markdown: string } };
        drafts.push(draft.rich_message.markdown);
        draftIds.push(draft.draft_id);
      }
      if (method === "sendMessage" && JSON.stringify(payload).includes("turn:stop:") && first === "finish_response") {
        throw new Error("Preview unavailable");
      }
      if (method === "editMessageText" && "rich_message" in payload) edits.push(payload as typeof edits[number]);
      if (method === "editMessageText" && "text" in payload) cleared.push(payload);
      if (method === "deleteMessage") {
        deleted.push((payload as { message_id: number }).message_id);
        if (first === "tool_search") throw new Error("Cannot delete preview");
      }
      if (method.startsWith("send") && !method.endsWith("Draft")) sends.push(JSON.stringify(payload));
      return previous(method, payload, signal);
    });
    const send = (text: string) => bot.sendMessage(user, chat, text, { messageThreadId: thread.topicId! });
    await send("Make a report");
    await started.promise;
    if (first === "text") {
      await vi.waitFor(() => expect(edits[0]?.rich_message.markdown).toContain("Reviewing the request"), { timeout: 3_000 });
      expect(edits[0]?.reply_markup).toMatchObject({ inline_keyboard: [[{ text: "Stop", callback_data: "turn:stop:1" }]] });
    }
    expect(drafts).toEqual([]);
    await send("Keep it short");
    const update = { text: "Use this image", requestId: randomUUID(), files: [new File([new Uint8Array(TEST_PNG)], "sample.png", { type: "image/png" })] };
    const accepted = await web.send(user.id, thread.id, update);
    expect(accepted.queued).toBe(false);
    expect(await web.send(user.id, thread.id, update)).toEqual(accepted);
    expect((await web.history(user.id, thread.id)).thread.activity).toMatchObject({ state: "generating", queuedTurns: 0 });
    release.resolve();
    if (first === "text") {
      await vi.waitFor(() => expect(drafts).toEqual(["Intermediate draft"]));
      const correction = await web.send(user.id, thread.id, { text: "Write it in French", requestId: randomUUID(), files: [] });
      expect(correction.queued).toBe(false);
    } else {
      await vi.waitFor(() => expect(services.turnCoordinator.draft(thread.id)?.thinking).toContain("Applying corrections"));
      expect(drafts).toEqual([]);
      if (first === "openui") {
        await web.send(user.id, thread.id, { text: "Show a metric", requestId: randomUUID(), files: [] });
      } else await send("Write it in French");
    }
    revised.resolve();
    if (first !== "openui") await vi.waitFor(() => expect(drafts.at(-1)).toBe("Revised"));
    if (first === "text") {
      expect(sends.filter(payload => payload.includes("turn:stop:"))).toHaveLength(2);
      expect(draftIds[0]).not.toBe(draftIds[1]);
      await bot.handleUpdate({ update_id: 99011, stopped_message_generation: {
        chat, draft_id: draftIds[0]!, message_thread_id: thread.topicId!,
      } });
    }
    final.resolve();
    await services.turnCoordinator.waitForIdle(thread.id);

    expect(runner).toHaveBeenCalledOnce();
    expect(contexts).toHaveLength(3);
    for (const [cycle, web] of [false, true, first === "text" || first === "openui"].entries()) {
      const { messages } = contexts[cycle]!;
      expect(getCurrentSystemPrompt(messages).includes("Proactively compose useful OpenUI")).toBe(web);
      const finish = getCurrentTools(messages).filter(tool => tool.name === "finish_response");
      expect(finish).toHaveLength(1);
      expect(JSON.stringify(finish[0]!.parameters).includes("openui_language")).toBe(web);
    }
    expect(JSON.stringify(contexts[2]!.messages)).toContain(first === "openui" ? "Show a metric" : "Write it in French");
    const request = JSON.stringify(contexts[1]!.messages);
    expect(request).toContain("Make a report");
    expect(request).toContain("Keep it short");
    expect(request.indexOf("Use this image")).toBeGreaterThan(request.indexOf("Keep it short"));
    expect(request).toContain(TEST_PNG.toString("base64"));
    const messages = await repos.messages.listThread(thread.id);
    expect(messages.map(m => m.role)).toEqual(["user", "user", "user", "user", "assistant"]);
    expect(messages.at(-1)?.text_plain).toBe("Revised answer");
    if (first === "openui") {
      const history = await web.history(user.id, thread.id);
      expect(history.messages.at(-1)).toMatchObject({ text: "Revised answer", openuiLanguage: "en", openui: expect.stringContaining("Metric(") });
    }
    expect(messages.every(m => m.pi_entry_id)).toBe(true);
    expect(new Set(messages.map(m => m.pi_entry_id)).size).toBe(messages.length);
    const runtime = await pi.runtime((await repos.threads.get(thread.id))!, (await repos.users.get(user.id))!);
    expect(messages.at(-1)?.pi_entry_id).toBe(runtime.session.sessionManager.getLeafId());
    const runs = await repos.turnRuns.listForThread(thread.id);
    expect(runs.map(run => run.status)).toEqual(["succeeded", "steered", "steered", "steered"]);
    expect(JSON.parse(runs[0]!.usage_json!).totalTokens).toBe(45);
    expect(runs.slice(1).every(run => run.steer_into_id === runs[0]!.id && !run.usage_json)).toBe(true);
    expect(methods).not.toContain("sendMessageDraft");
    if (first === "openui") expect(drafts).toEqual(["Revised answer"]);
    else {
      expect(drafts).toEqual([...(first === "text" ? ["Intermediate draft"] : []), "Revised", "Revised answer"]);
      expect(draftIds.at(-1)).toBe(draftIds.at(-2));
    }
    if (first === "text") expect(deleted).toContain(edits[0]!.message_id);
    if (first === "tool_search") {
      expect(deleted).toHaveLength(1);
      expect(cleared).toContainEqual(expect.objectContaining({ message_id: deleted[0], reply_markup: { inline_keyboard: [] } }));
    }
    if (first === "finish_response") expect(deleted).toHaveLength(0);
    expect(sends.filter(text => text.includes("🌐 Use this image"))).toHaveLength(1);
    expect(sends.join(" ")).not.toMatch(/Old answer|Intermediate draft|old\.txt|next turn/);
    expect(sends.join(" ")).toContain("Revised answer");
    expect((await repos.files.listForThreads([thread.id])).map(file => file.name)).toEqual(["sample.png"]);
    expect(await repos.turnActivity.pending(Date.now())).toEqual([]);
  } finally {
    release.resolve();
    revised.resolve();
    final.resolve();
    await services.turnCoordinator.waitForIdle();
    await pi.dispose();
    await env.dispose();
  }
});
