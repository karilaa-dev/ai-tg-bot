import { fixtureUuid } from "./uuid-fixtures.js";
import { describe, expect, it } from "vitest";
import { groupThreads, recencyGroup, threadPreview, threadPreviewParts } from "../../src/web/client/chat/thread-groups.js";

// Local time, so the calendar arithmetic matches what a visitor sees.
const now = new Date(2026, 9, 23, 15, 30).getTime();
const at = (month: number, day: number, hour = 12, year = 2026) => new Date(year, month, day, hour).getTime();

describe("chat thread recency groups", () => {
  it("uses local calendar days for today, yesterday, the previous week, and the last 30 days", () => {
    expect(recencyGroup(at(9, 23, 0), now)).toEqual({ kind: "today" });
    expect(recencyGroup(now + 60_000, now)).toEqual({ kind: "today" });
    expect(recencyGroup(at(9, 22, 23), now)).toEqual({ kind: "yesterday" });
    expect(recencyGroup(at(9, 22, 0), now)).toEqual({ kind: "yesterday" });
    expect(recencyGroup(at(9, 21, 23), now)).toEqual({ kind: "week" });
    expect(recencyGroup(at(9, 16, 0), now)).toEqual({ kind: "week" });
    expect(recencyGroup(at(9, 15, 23), now)).toEqual({ kind: "month" });
    expect(recencyGroup(at(8, 23, 0), now)).toEqual({ kind: "month" });
    expect(recencyGroup(at(8, 22, 23), now)).toEqual({ kind: "calendar", year: 2026, month: 8 });
    expect(recencyGroup(at(11, 31, 12, 2025), now)).toEqual({ kind: "calendar", year: 2025, month: 11 });
  });

  it("orders groups newest first and keeps the incoming order inside each group", () => {
    const threads = [
      { id: fixtureUuid(1), lastActivity: at(9, 23, 9) },
      { id: fixtureUuid(2), lastActivity: at(6, 2) },
      { id: fixtureUuid(3), lastActivity: at(9, 23, 8) },
      { id: fixtureUuid(4), lastActivity: at(8, 1) },
      { id: fixtureUuid(5), lastActivity: at(9, 22) },
      { id: fixtureUuid(6), lastActivity: at(9, 1) },
      { id: fixtureUuid(7), lastActivity: at(10, 30, 12, 2025) },
    ];
    const groups = groupThreads(threads, now);
    expect(groups.map(group => [group.key, group.threads.map(thread => thread.id)])).toEqual([
      ["today", [fixtureUuid(1), fixtureUuid(3)]], ["yesterday", [fixtureUuid(5)]], ["month", [fixtureUuid(6)]], ["2026-09", [fixtureUuid(4)]], ["2026-07", [fixtureUuid(2)]], ["2025-11", [fixtureUuid(7)]],
    ]);
  });
});

it("keeps recent chat previews readable without changing plain punctuation", () => {
  expect(threadPreview("## Начните с **Сечеды**, потом — [Брайес](https://example.com/lake).")).toBe("Начните с Сечеды, потом — Брайес.");
  expect(threadPreview("Open `my_file.ts`\nfor __details__")).toBe("Open my_file.ts for details");
  expect(threadPreview("2 * 3 = 6, snake_case, **incomplete")).toBe("2 * 3 = 6, snake_case, **incomplete");
  expect(threadPreview()).toBe("");
});

it("preserves nested emphasis and code without creating active links or images in a preview", () => {
  const text = "**[Важный _текст_](https://example.com)** и `a_b` ![фото](https://example.com/photo.png)";
  expect(threadPreview(text)).toBe("Важный текст и a_b фото");
  const parts = threadPreviewParts(text);
  expect(parts.find(part => part.text === "текст")).toMatchObject({ bold: true, italic: true });
  expect(parts.find(part => part.text === "a_b")).toMatchObject({ code: true });
  expect(threadPreview("Цена \\*примерно\\* 5")).toBe("Цена *примерно* 5");
});
