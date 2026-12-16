import assert from "node:assert/strict";
import { Api } from "grammy";
import type { TurnInput } from "../../src/ai/types.js";
import { CodexRuntimeManager } from "../../src/codex/runtime.js";
import type { AppConfig } from "../../src/config.js";
import type { AppDatabase } from "../../src/db/index.js";
import type { Repos } from "../../src/db/repos/index.js";
import type { ThreadRow } from "../../src/db/types.js";
import { sha256Hex } from "../../src/files/hash.js";
import { telegramFileSource } from "../../src/files/telegramSource.js";
import { createLogger } from "../../src/logger.js";
import { SANDBOX_WORKSPACE } from "../../src/sandbox/paths.js";
import type { ModalRuntime } from "../../src/modal/runtime.js";

// The same disposable DB and Volume check runs against the Docker fixture or,
// with --live --codex, paid inference. No Telegram transport is enabled.
export async function checkCodexRollouts({ config, db, repos, runtime, userId, stop, media }: {
  media: readonly (readonly ["audio" | "image", string, Buffer, string])[];
  config: AppConfig; db: AppDatabase; repos: Repos; runtime: ModalRuntime; userId: number; stop(): Promise<void>;
}) {
  const logger = createLogger(config);
  const user = await repos.users.ensure({ tgId: userId });
  const thread = await repos.threads.create({ userId, topicId: null, title: "Recall check" });
  const api = new Api(config.BOT_TOKEN, { fetch: async () => { throw new Error("Telegram disabled in smoke test"); } });
  const codex = new CodexRuntimeManager({ config, logger, db, repos, commandRuntime: runtime });

  async function ask(target: ThreadRow, text: string, attachments: typeof media = []) {
    const current = (await repos.threads.get(target.id))!;
    const message = await repos.messages.insert({ threadId: current.id, role: "user", content: { text }, textPlain: text });
    const currentFileIds: string[] = [];
    for (const [type, name, bytes, mimeType] of attachments) {
      const file = await repos.files.insertFile({
        userId, threadId: current.id, messageId: message.id, name, type, mimeType,
        size: bytes.length, contentSha256: sha256Hex(bytes), isInline: true, extractionStatus: "source_only",
      });
      await repos.files.rememberTelegramObservation(file.id, telegramFileSource({ fileId: name, mimeType }), {
        direction: "inbound", mediaKind: type === "audio" ? "voice" : "photo",
        refs: [{ fileId: name, size: bytes.length, primary: true }],
      });
      currentFileIds.push(file.id);
    }
    const input: TurnInput = {
      api, config, db, repos, logger, user, thread: current, text, userMessageId: message.id, chatId: userId, t: key => key,
    };
    const session = await codex.runtime(current, user);
    await session.bridge.beginTurn({
      api, chatId: userId, userMessageId: message.id, currentFileIds,
      resolveFile: async () => { throw new Error("Expected native local media inputs."); },
    });
    const called = new Set<string>();
    try {
      const { text: answer, provider, turnId } = await session.run(input, message, event => {
        if (event.type === "tool_execution_end" && !event.isError) called.add(event.toolName);
      });
      console.log(`Native turn completed via ${provider}.`, ...called);
      const saved = await repos.messages.insert({
        threadId: current.id, role: "assistant", content: { text: answer }, textPlain: answer, codexTurnId: turnId,
      });
      return { called, answer, saved, turnId };
    } finally {
      await session.bridge.endTurn();
    }
  }

  try {
    const first = await ask(thread, "Remember the project identifier ORCHID-742 and the city Helsinki for later. " +
      "Call search_thread for ORCHID and use the shell to write the word checked into proof.txt, then acknowledge. Do not use memo.", media);
    assert(first.called.has("search_thread") && first.called.has("exec_command"), "Expected a chat tool and a native command.");
    const proof = await runtime.readWorkspaceFile({
      userId, threadId: thread.id, virtualPath: SANDBOX_WORKSPACE + "/proof.txt", maxBytes: 1024,
    });
    assert.equal(proof.bytes.toString().trim(), "checked");
    await codex.compact(thread, user);
    await stop();
    const recall = "What are the project identifier and city? Answer from the conversation without tools.";
    const resumed = await ask(thread, recall);
    assert(resumed.answer.includes("ORCHID-742") && resumed.answer.includes("Helsinki"), "Cold resume lost project facts.");
    const child = await repos.threads.create({
      userId, parentThreadId: thread.id, forkPointMessageId: resumed.saved.id, title: "Fork check", topicId: null,
    });
    await codex.fork(thread, child, user, resumed.turnId);
    const forked = await ask(child, recall);
    assert(forked.answer.includes("ORCHID-742") && forked.answer.includes("Helsinki"), "Fork lost project facts.");
    console.log("Codex tools, native compaction, VM replacement and fork recall passed.");
  } finally {
    await codex.dispose();
  }
}
