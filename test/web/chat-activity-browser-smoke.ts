import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import type { ChatHistory } from "../../src/web/chat-types.js";
import type { ToolActivity } from "../../src/ai/toolActivity.js";
import { fixtureUuid } from "./uuid-fixtures.js";
import { server } from "./chat-preview.js";

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 780 }, locale: "en-US" });
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const threadId = fixtureUuid(2);
  const chat = new URL("?thread=" + threadId, server.url).href;
  const settings = new URL("?view=settings", server.url).href;
  const startedAt = Date.now() - 83_000;
  let computer = false;
  let phase: "working" | "answering" | "done" = "working";
  const activity: ToolActivity = {
    version: 1, omittedCalls: 0, reasoning: ["I’ll check the files and run the tests.", "Both checks passed. I’ll take a look at the screenshot.", "Checking the mobile layout"],
    summaryIndices: [2],
    calls: [
      ...["ls", "bun test"].map((command, index) => ({
        id: "call-" + index, name: "exec_command", reasoningBefore: 1, status: "succeeded" as const, durationMs: 650,
        args: { format: "json" as const, text: JSON.stringify({ command }), truncated: false }, result: null,
      })),
      { id: "call-2", name: "view_image", reasoningBefore: 3, status: "running", durationMs: null, args: null, result: null },
    ],
  };
  await page.route("**/api/chat/threads/" + threadId + "/messages*", async route => {
    const response = await route.fetch();
    const data: ChatHistory = await response.json();
    data.messages = [{ id: 1, threadId, role: "user", text: "Check the website on mobile.", thinking: null, attachments: [], createdAt: startedAt }];
    if (computer) data.thread.device = { deviceId: fixtureUuid(19), platform: "linux", name: "Laptop", folder: "/home/test", mode: "auto" };
    if (phase !== "working") activity.calls[2]!.status = "succeeded";
    if (phase === "done") {
      data.messages.push({ id: 2, threadId, role: "assistant", text: "Everything fits.", thinking: null, attachments: [], createdAt: Date.now(),
        durationMs: 86_000, toolActivity: activity });
    } else {
      data.thread.activity = { state: "generating", startedAt, queuedTurns: 0 };
      data.draft = { text: phase === "answering" ? "Everything" : "", thinking: "", toolActivity: activity };
    }
    await route.fulfill({ response, json: data });
  });
  const toggle = page.getByRole("switch", { name: "Show progress in cloud chats" });
  const change = async (enable: boolean) => {
    await page.goto(settings);
    assert.equal(await toggle.isChecked(), !enable);
    const saved = page.waitForResponse(r => r.url().endsWith("/api/chat/settings") && r.request().method() === "PATCH");
    await toggle.click();
    assert.equal((await saved).status(), 200);
    await page.reload();
    assert.equal(await toggle.isChecked(), enable);
  };
  await page.goto(chat);
  await page.locator(".chain-trigger").waitFor();
  assert.equal(await page.locator(".activity-flow").count(), 0);
  await change(true);
  await page.goto(chat);
  await page.getByText("Ran 2 commands").waitFor();
  await change(false);
  computer = true;
  await page.goto(chat);
  const flow = page.locator(".activity-flow");
  await flow.getByText("Viewing image").waitFor();
  assert.equal(await flow.locator(".activity-update").count(), 2);
  assert.equal(await flow.locator(".tool-call").count(), 0);
  await flow.getByText("Checking the mobile layout").waitFor();
  await page.setViewportSize({ width: 360, height: 740 });
  await flow.getByText("Ran 2 commands").click();
  await flow.locator("summary.tool-summary").last().click();
  await flow.getByText("bun test", { exact: false }).first().waitFor();
  assert(await flow.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  phase = "answering";
  await page.getByText("Everything", { exact: true }).waitFor();
  assert.equal(await flow.locator(".chain-trigger").getAttribute("aria-expanded"), "false");
  assert.equal(await flow.locator(".activity-list").count(), 0);
  phase = "done";
  await page.getByText("Everything fits.").waitFor();
  await flow.getByText("Worked for 1m 26s").click();
  await flow.getByText("Viewed 1 image").click();
  await flow.getByText("Checking the mobile layout").waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS: cloud activity opt-in persists, computer chats group tools and fold when the answer starts");
} finally {
  await browser.close();
  await server.stop(true);
}
