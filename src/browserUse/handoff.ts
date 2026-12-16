import { z } from "zod";
import type { Page } from "playwright-core";
import type { MessageRow } from "../db/types.js";
import { savedToolActivity, type ToolCallDetail } from "../ai/toolActivity.js";
import { BrowserUseRuntimeError, DEFAULT_VIEWPORT, hasPersonalInput } from "./pageOperations.js";

// Only the original, pre-handoff preview belongs in the message. Live frames
// and user input never enter a tool result, message, attachment or log.
const saved = z.object({
  tabId: z.uuid(),
  url: z.httpUrl().max(8192),
  thumbnail: z.string().max(96 * 1024).optional(),
  signIn: z.literal(true).optional(),
});
export type BrowserHandoff = z.infer<typeof saved>;

export function hasSignInControl(snapshot: string) {
  return /\b(?:button|link) "(?:log ?in|sign ?in|войти|увійти)"/iu.test(snapshot);
}

const visitedPage = z.object({ tab_id: z.uuid(), url: z.url({ protocol: /^https$/ }), snapshot: z.string().optional() });
const signedOut = /\bnot (?:signed|logged) in|\b(?:signed|logged) out|не (?:авторизован|вош[её]л|увійшов)/iu;

function toolPage(call: ToolCallDetail | undefined) {
  if (call?.result?.format !== "json" || call.result.truncated) return;
  return visitedPage.safeParse(JSON.parse(call.result.text)).data;
}

// Older answers could report a signed-out account and close the browser.
// Recover only an unambiguous visit with a real sign-in control. Never use a
// destination from chat text or replay actions, callback URLs or query strings.
export function savedBrowserHandoff(message: Pick<MessageRow, "role" | "kind" | "text_plain" | "content_json">): BrowserHandoff | undefined {
  if (message.role !== "assistant" || message.kind !== "text") return;
  const content = message.content_json;
  try {
    if (content.includes('"browserHandoff"')) return saved.safeParse(JSON.parse(content)?.browserHandoff).data;
    if (!content.includes('"browser_open"') || !signedOut.test(message.text_plain)) return;
    const activity = savedToolActivity(JSON.parse(content)?.toolActivity);
    if (!activity || activity.omittedCalls) return;
    const calls = activity.calls.filter(call => call.status === "succeeded" && call.name.startsWith("browser_"));
    if (calls.some(call => !["browser_open", "browser_snapshot", "browser_close_session"].includes(call.name))) return;
    const opened = calls.filter(call => call.name === "browser_open");
    if (opened.length !== 1) return;
    const page = toolPage(opened[0]);
    const view = toolPage(calls.findLast(call => call.name === "browser_snapshot"));
    if (!page || !view?.snapshot || view.tab_id !== page.tab_id || !hasSignInControl(view.snapshot)) return;
    const origin = new URL(page.url).origin;
    if (new URL(view.url).origin !== origin) return;
    return { tabId: page.tab_id, url: origin + "/", signIn: true };
  }
  catch { return undefined; }
}

export function restartAddress(page: Page) {
  const url = URL.parse(page.url());
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    return "";
  }
  // A login callback, OAuth state or fragment can contain a one-time secret.
  url.hash = "";
  url.search = "";
  return url.href;
}

export async function prepareHandoff(tabId: string, page: Page): Promise<BrowserHandoff> {
  const url = restartAddress(page);
  if (!url) throw new BrowserUseRuntimeError("invalid_page", "Open a website before requesting user action.");
  const thumbnail = hasPersonalInput(page) ? undefined : await captureThumbnail(page).catch(() => undefined);
  return saved.parse({ tabId, url, thumbnail });
}

async function captureThumbnail(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { width, height } = page.viewportSize() ?? DEFAULT_VIEWPORT;
    const { cssVisualViewport: view } = await cdp.send("Page.getLayoutMetrics");
    const { data } = await cdp.send("Page.captureScreenshot", {
      format: "jpeg", quality: 60, captureBeyondViewport: false, optimizeForSpeed: true,
      clip: { x: view.pageX, y: view.pageY, width, height, scale: Math.min(1, 480 / width) },
    });
    // CDP applies the cloud display's device scale after the CSS clip.
    const image = new Bun.Image(Buffer.from(data, "base64"));
    const thumbnail = (await image.metadata()).width > 480
      ? await image.resize(480).jpeg({ quality: 60 }).toBase64() : data;
    return thumbnail.length <= 96 * 1024 ? thumbnail : undefined;
  } finally {
    void cdp.detach().catch(() => undefined);
  }
}
