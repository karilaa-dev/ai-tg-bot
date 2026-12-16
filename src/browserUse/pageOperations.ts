import type { Page } from "playwright-core";

const MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024;

export const SCREEN = { width: 2560, height: 1440 } as const;
export const DEFAULT_VIEWPORT = { width: 1920, height: 1080 } as const;
const COMPACT_VIEWPORT = { width: 1600, height: 900 } as const;
const SNAPSHOT_CHUNK_CHARS = 12_000;
const MAX_SNAPSHOT_CHARS = 120_000;
const MAX_INTERACTIVE_REFS = 500;

export class BrowserUseRuntimeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "BrowserUseRuntimeError";
  }
}

// Playwright's ARIA snapshot includes even password values. Once the user
// types, read visible prose and control labels instead of form values.
const personalInput = new WeakSet<Page>();
export function markPersonalInput(page: Page) { personalInput.add(page); }
export function hasPersonalInput(page: Page) { return personalInput.has(page); }

const editable = 'textarea, [contenteditable]:not([contenteditable="false"])';
export function privateFields(page: Page, all = hasPersonalInput(page)) {
  const selector = (all
    ? "input:not([type=button],[type=submit],[type=reset])"
    : 'input[type="password"], input[autocomplete~="one-time-code"]') + ", " + editable;
  return page.frames().map(frame => frame.locator(selector));
}

export async function inspectPage(page: Page, offset: number, includeScreenshot: boolean) {
  const refs = await page.evaluate<InteractiveRef[]>(interactiveRefsScript(MAX_INTERACTIVE_REFS));
  const mask = privateFields(page);
  const body = page.locator("body");
  const useText = personalInput.has(page) || (await Promise.all(mask.map(field => field.count().catch(() => 1)))).some(Boolean);
  const semantic = (!useText && await body.ariaSnapshot({ timeout: 10_000 }).catch(() => ""))
    || await page.evaluate<string>(`(() => {
      const nodes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const text = [];
      for (let node; (node = nodes.nextNode());) {
        const parent = node.parentElement;
        if (node.data.trim() && !parent.closest('${editable}') && parent.checkVisibility({ visibilityProperty: true })) {
          text.push(node.data.trim());
        }
      }
      return text.join("\\n");
    })()`).catch(() => "");
  const refText = refs.map((ref) =>
    `[ref=${ref.ref}] ${ref.role}${ref.name ? ` ${JSON.stringify(ref.name)}` : ""}${ref.href ? ` href=${ref.href}` : ""}`
  ).join("\n");
  const full = [semantic, refText && `Interactive elements:\n${refText}`]
    .filter(Boolean)
    .join("\n\n")
    .slice(0, MAX_SNAPSHOT_CHARS);
  const chunk = full.slice(offset, offset + SNAPSHOT_CHUNK_CHARS);
  const nextOffset = offset + chunk.length;
  const output: Record<string, unknown> = {
    url: page.url(),
    snapshot: chunk,
    refs_count: refs.length,
    truncated: full.length >= MAX_SNAPSHOT_CHARS,
    total_chars: full.length,
    has_more: nextOffset < full.length,
    ...(nextOffset < full.length ? { next_offset: nextOffset } : {}),
  };
  if (includeScreenshot) {
    const screenshot = await page.screenshot({ type: "png", fullPage: false, mask });
    if (screenshot.length <= MAX_SCREENSHOT_BYTES) {
      output.screenshot_base64 = screenshot.toString("base64");
      output.screenshot_media_type = "image/png";
      output.screenshot_size = screenshot.length;
    }
  }
  return { output, refs: new Map(refs.map((ref) => [ref.ref, { href: ref.href }])) };
}

export async function capturePage(page: Page, fullPage: boolean) {
  const viewport = await chooseScreenshotViewport(page);
  let bytes = await page.screenshot({ type: "png", fullPage, mask: privateFields(page) });
  let mediaType = "image/png";
  if (bytes.length > MAX_SCREENSHOT_BYTES && fullPage) {
    bytes = await page.screenshot({ type: "jpeg", quality: 85, fullPage: true, mask: privateFields(page) });
    mediaType = "image/jpeg";
  }
  assertImageSize(bytes);
  return { bytes, mediaType, viewport };
}

interface InteractiveRef {
  ref: string;
  role: string;
  name: string;
  href?: string;
}

function interactiveRefsScript(limit: number): string {
  return `(() => {
    const marker = "data-ai-tg-browser-ref";
    document.querySelectorAll("[" + marker + "]").forEach((element) => element.removeAttribute(marker));
    const selector = ["a[href]", "button", "input", "select", '${editable}', "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=tab]", "[tabindex]"] .join(",");
    const visible = Array.from(document.querySelectorAll(selector)).filter((element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
    }).slice(0, ${limit});
    return visible.map((element, index) => {
      const ref = "e" + (index + 1);
      element.setAttribute(marker, ref);
      const role = element.getAttribute("role") || ({A:"link",BUTTON:"button",INPUT:"input",SELECT:"select",TEXTAREA:"textarea"}[element.tagName] || element.tagName.toLowerCase());
      const label = element.getAttribute("aria-label") || element.getAttribute("title") || element.getAttribute("placeholder")
        || (!element.closest('${editable}') && !element.querySelector('${editable}') && element.innerText)
        || (element.matches("input[type=submit],input[type=button]") ? element.value : "");
      const href = element instanceof HTMLAnchorElement ? element.href : undefined;
      return {ref, role, name: String(label).trim().replace(/\\s+/g, " ").slice(0, 300), ...(href ? {href} : {})};
    });
  })()`;
}

async function chooseScreenshotViewport(page: Page): Promise<{ width: number; height: number }> {
  await page.setViewportSize(DEFAULT_VIEWPORT);
  await page.waitForTimeout(100);
  const measured = await page.evaluate<{ scrollWidth: number; contentWidth: number }>(`(() => {
    const root = document.documentElement;
    const main = document.querySelector("main, [role=main]");
    const elements = main ? [main] : Array.from(document.body?.children || []);
    const rects = elements.map((element) => element.getBoundingClientRect()).filter((rect) => rect.width > 0 && rect.height > 0);
    const left = rects.length ? Math.min(...rects.map((rect) => rect.left)) : 0;
    const right = rects.length ? Math.max(...rects.map((rect) => rect.right)) : window.innerWidth;
    return {scrollWidth: root.scrollWidth, contentWidth: Math.max(0, right - left)};
  })()`);
  if (measured.scrollWidth > DEFAULT_VIEWPORT.width + 8) {
    await page.setViewportSize(SCREEN);
    return SCREEN;
  }
  if (measured.contentWidth < DEFAULT_VIEWPORT.width * 0.65) {
    await page.setViewportSize(COMPACT_VIEWPORT);
    const compactOverflow = await page.evaluate<number>("document.documentElement.scrollWidth - window.innerWidth");
    if (compactOverflow <= 8) return COMPACT_VIEWPORT;
    await page.setViewportSize(DEFAULT_VIEWPORT);
  }
  return DEFAULT_VIEWPORT;
}

function assertImageSize(bytes: Buffer): void {
  if (bytes.length > MAX_SCREENSHOT_BYTES) throw new Error("Browser screenshot is too large to attach.");
}
