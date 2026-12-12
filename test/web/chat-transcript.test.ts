import { describe, expect, it } from "vitest";
import type { WebMessage } from "../../src/web/types.js";
import { mergeMessages } from "../../src/web/client/chat/transcript.js";
import { fixtureUuid } from "./uuid-fixtures.js";

const message = (id: number): WebMessage => ({
  id, threadId: fixtureUuid(1), role: "assistant", text: String(id), createdAt: id, thinking: null, attachments: [],
});

describe("transcript history", () => {
  it("keeps the same array when a poll returns a cached tail or no messages", () => {
    const history = [message(1), message(2), message(3)];
    expect(mergeMessages(history, history.slice(1))).toBe(history);
    expect(mergeMessages(history, [])).toBe(history);
  });

  it("merges older pages and applies fresh versions of overlapping messages without mutating the previous page", () => {
    const original = message(3);
    const earlier = message(1);
    const history = [message(2), original];
    const updated = { ...original, telegramSyncFailed: true };
    const merged = mergeMessages(history, [updated, message(4)]);
    expect(merged[1]).toBe(updated);
    expect(mergeMessages(merged, [earlier])).toEqual([earlier, history[0], updated, message(4)]);
    expect(history).toEqual([message(2), message(3)]);
  });
});
