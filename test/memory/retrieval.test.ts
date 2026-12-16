import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos, type Repos } from "../../src/db/repos/index.js";
import { telegramFileSource } from "../../src/files/telegramSource.js";
import { hybridSearch, threadChainScope } from "../../src/memory/retrieval.js";
import { isUuid } from "../../src/utils/uuid.js";

describe("Codex retrieval tools backend", () => {
  let db: AppDatabase;
  let repos: Repos;

  beforeEach(async () => {
    db = createDatabase(loadTestConfig());
    await db.initialize();
    repos = createRepos(db.db, db.search);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("merges message and file-chunk lexical hits", async () => {
    const user = await repos.users.ensure({ tgId: 301, firstName: "Lexical" });
    const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
    const message = await repos.messages.insert({
      threadId: thread.id,
      role: "user",
      content: { text: "orchid release checklist" },
      textPlain: "orchid release checklist",
    });
    const file = await repos.files.insertFile({
      userId: user.tg_id,
      threadId: thread.id,
      messageId: message.id,
      type: "txt",
      name: "notes.txt",
      size: 10,
      isInline: false,
    });
    const chunk = await repos.files.insertChunk({ fileId: file.id, idx: 0, content: "orchid deployment detail" });
    const scope = await threadChainScope(repos, thread);
    expect(isUuid(thread.id)).toBe(true);
    expect(isUuid(file.id)).toBe(true);
    expect(scope).toEqual({
      threadIds: [thread.id],
      messageScopes: [{ threadId: thread.id }],
      messageIds: [message.id],
      fileIds: [file.id],
    });
    expect(message.id).toEqual(expect.any(Number));
    expect(chunk.id).toEqual(expect.any(Number));

    const hits = await hybridSearch({
      search: db.search,
      repos,
      threadIds: scope.threadIds,
      messageScopes: scope.messageScopes,
      messageIds: scope.messageIds,
      fileIds: scope.fileIds,
      query: "orchid",
      k: 10,
    });

    expect(hits).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "message", ref_id: message.id }),
      expect.objectContaining({ kind: "chunk", ref_id: chunk.id }),
    ]));
  });

  it("uses FTS for message-only search", async () => {
    const user = await repos.users.ensure({ tgId: 302, firstName: "Vector" });
    const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
    const message = await repos.messages.insert({
      threadId: thread.id,
      role: "user",
      content: { text: "meaning probe available" },
      textPlain: "meaning probe available",
    });
    const hits = await hybridSearch({
      search: db.search,
      repos,
      threadIds: [thread.id],
      fileIds: [],
      query: "meaning probe",
      k: 3,
    });

    expect(hits[0]).toMatchObject({ kind: "message", ref_id: message.id });
  });

  it.each(["succeeded", "failed"] as const)("admits confirmed predecessor replies beyond a queued input's cutoff when execution %s", async status => {
    const user = await repos.users.ensure({ tgId: 320, firstName: "Queued" });
    const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
    const accept = (id: number, text: string) => repos.turnRuns.accept({
      userId: user.tg_id, threadId: thread.id, chatId: user.tg_id, messageThreadId: null, locale: "en",
      kind: "text", content: { text }, textPlain: text, sources: [{ updateId: id, messageId: id }],
    });
    const first = await accept(1, "create a report");
    const second = await accept(2, "review that report");
    const future = await accept(3, "reportneedle");
    const scopeForSecond = () => threadChainScope(repos, thread, second.userMessage.id);
    const attach = (messageId: number, name: string) => repos.files.insertFile({
      userId: user.tg_id, threadId: thread.id, messageId, type: "txt", name,
      size: 1, contentMd: "x", isInline: true,
    });
    await attach(future.userMessage.id, "future.txt");
    await repos.turnRuns.claimRunning(first.turnRun.id);
    const result = await repos.messages.insert({
      threadId: thread.id, role: "assistant", content: {}, textPlain: "delivered reportneedle for review",
    });
    const report = await attach(result.id, "report.txt");
    await repos.turnRuns.markAwaitingDelivery(first.turnRun.id, { resultMessageId: result.id });
    expect((await scopeForSecond()).fileIds).toEqual([]);
    if (status === "succeeded") await repos.turnRuns.markSucceeded(first.turnRun.id, result.id);
    else await repos.turnRuns.markFailed(first.turnRun.id, "attachment_preparation_failed", "delivered");
    await repos.messages.insert({ threadId: thread.id, role: "assistant", content: {}, textPlain: "reportneedle" });

    const scope = await scopeForSecond();
    expect(scope.messageIds).toEqual([first.userMessage.id, second.userMessage.id, result.id]);
    expect(scope.fileIds).toEqual([report.id]);
    expect((await repos.files.listByIds(scope.fileIds, scope.messageScopes))[0]?.name).toBe("report.txt");
    expect(await db.search.searchMessages(scope.threadIds, "reportneedle", 1, scope.messageScopes))
      .toMatchObject([{ id: result.id }]);
    expect((await threadChainScope(repos, thread, first.userMessage.id)).messageIds).toEqual([first.userMessage.id]);
    expect((await threadChainScope(repos, thread, 0)).messageIds).toEqual([]);
    const fork = await repos.threads.create({
      userId: user.tg_id, topicId: 320, title: "Fork", parentThreadId: thread.id,
      forkPointMessageId: second.userMessage.id,
    });
    expect((await threadChainScope(repos, fork, second.userMessage.id)).fileIds).toEqual([]);
  });

  it("keeps message and file retrieval inside a fork boundary", async () => {
    const user = await repos.users.ensure({ tgId: 303, firstName: "Fork" });
    const parent = await repos.threads.activeForUserTopic(user.tg_id, null);
    const before = await repos.messages.insert({
      threadId: parent.id,
      role: "user",
      content: { text: "visible pre-fork sentinel" },
      textPlain: "visible pre-fork sentinel",
    });
    const visibleFile = await repos.files.insertFile({
      userId: user.tg_id,
      threadId: parent.id,
      messageId: before.id,
      type: "txt",
      name: "visible.txt",
      size: 1,
      contentMd: "v",
      isInline: true,
    });
    const fork = await repos.threads.create({
      userId: user.tg_id,
      topicId: 303,
      title: "Fork",
      parentThreadId: parent.id,
      forkPointMessageId: before.id,
    });
    const after = await repos.messages.insert({
      threadId: parent.id,
      role: "assistant",
      content: { text: "hidden post-fork sentinel" },
      textPlain: "hidden post-fork sentinel",
    });
    const hiddenFile = await repos.files.insertFile({
      userId: user.tg_id,
      threadId: parent.id,
      messageId: after.id,
      type: "txt",
      name: "hidden.txt",
      size: 1,
      contentMd: "h",
      isInline: true,
    });
    const local = await repos.messages.insert({
      threadId: fork.id,
      role: "user",
      content: { text: "visible fork-local sentinel" },
      textPlain: "visible fork-local sentinel",
    });

    const scope = await threadChainScope(repos, fork);
    expect(scope.messageIds).toEqual([before.id, local.id]);
    expect(scope.fileIds).toContain(visibleFile.id);
    expect(scope.fileIds).not.toContain(hiddenFile.id);
    const hits = await hybridSearch({
      search: db.search,
      repos,
      threadIds: scope.threadIds,
      messageScopes: scope.messageScopes,
      messageIds: scope.messageIds,
      fileIds: scope.fileIds,
      query: "sentinel",
      k: 10,
    });
    expect(hits.some((hit) => hit.kind === "message" && hit.ref_id === after.id)).toBe(false);
  });

  it("applies message boundaries before the FTS limit", async () => {
    const user = await repos.users.ensure({ tgId: 305, firstName: "Bounded FTS" });
    const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
    const allowed = await repos.messages.insert({
      threadId: thread.id,
      role: "user",
      content: { text: "boundaryneedle with deliberately weaker ranking filler filler filler filler" },
      textPlain: "boundaryneedle with deliberately weaker ranking filler filler filler filler",
    });
    await repos.messages.insert({
      threadId: thread.id,
      role: "assistant",
      content: { text: "boundaryneedle" },
      textPlain: "boundaryneedle",
    });

    await expect(db.search.searchMessages(
      [thread.id],
      "boundaryneedle",
      1,
      [{ threadId: thread.id, maxMessageId: allowed.id }],
    )).resolves.toEqual([expect.objectContaining({ id: allowed.id })]);
  });

  it("hides later queued messages and their attachments behind the active message boundary", async () => {
    const user = await repos.users.ensure({ tgId: 304, firstName: "FIFO" });
    const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
    const activeFile = await repos.files.insertFile({
      userId: user.tg_id,
      threadId: thread.id,
      type: "txt",
      name: "active.txt",
      size: 6,
      contentMd: "active",
      isInline: true,
    });
    const queuedFile = await repos.files.insertFile({
      userId: user.tg_id,
      threadId: thread.id,
      type: "txt",
      name: "queued.txt",
      size: 6,
      contentMd: "queued",
      isInline: true,
    });
    const active = await repos.turnRuns.accept({
      userId: user.tg_id,
      threadId: thread.id,
      chatId: user.tg_id,
      messageThreadId: null,
      locale: "en",
      kind: "file",
      content: { text: "active" },
      textPlain: "active",
      sources: [{ updateId: 3041, messageId: 1 }],
      attachments: [{ fileId: activeFile.id }],
    });
    const queued = await repos.turnRuns.accept({
      userId: user.tg_id,
      threadId: thread.id,
      chatId: user.tg_id,
      messageThreadId: null,
      locale: "en",
      kind: "file",
      content: { text: "queued" },
      textPlain: "queued",
      sources: [{ updateId: 3042, messageId: 2 }],
      attachments: [{ fileId: queuedFile.id }],
    });

    const scope = await threadChainScope(repos, thread, active.userMessage.id);
    expect(scope.messageIds).toContain(active.userMessage.id);
    expect(scope.messageIds).not.toContain(queued.userMessage.id);
    expect(scope.fileIds).toContain(activeFile.id);
    expect(scope.fileIds).not.toContain(queuedFile.id);
  });

  it("hides an inbound upload until durable turn acceptance attaches it", async () => {
    const user = await repos.users.ensure({ tgId: 306, firstName: "Inbound Boundary" });
    const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
    const active = await repos.messages.insert({
      threadId: thread.id,
      role: "user",
      content: { text: "active turn" },
      textPlain: "active turn",
    });
    const pending = await repos.files.insertFile({
      userId: user.tg_id,
      threadId: thread.id,
      type: "pdf",
      extractionStatus: "source_only",
      name: "later.pdf",
      size: 100,
      isInline: false,
    });
    await repos.files.rememberTelegramObservation(
      pending.id,
      telegramFileSource({ fileId: "pending-file", fileUniqueId: "pending-unique" }),
      {
        direction: "inbound",
        mediaKind: "document",
        telegramMessageId: 9001,
        refs: [{ fileId: "pending-file", fileUniqueId: "pending-unique", primary: true }],
      },
    );

    const beforeAcceptance = await threadChainScope(repos, thread, active.id);
    expect(beforeAcceptance.fileIds).not.toContain(pending.id);

    await repos.files.setMessageId(pending.id, active.id);
    const afterAcceptance = await threadChainScope(repos, thread, active.id);
    expect(afterAcceptance.fileIds).toContain(pending.id);
  });
});
