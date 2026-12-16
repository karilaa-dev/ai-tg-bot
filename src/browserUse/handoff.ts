import { z } from "zod";
import type { Page } from "playwright-core";
import type { MessageRow } from "../db/types.js";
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

export function savedBrowserHandoff(message: Pick<MessageRow, "role" | "kind" | "content_json">): BrowserHandoff | undefined {
  if (message.role !== "assistant" || message.kind !== "text" || !message.content_json.includes('"browserHandoff"')) return;
  try {
    return saved.safeParse(JSON.parse(message.content_json)?.browserHandoff).data;
  } catch { return undefined; }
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
