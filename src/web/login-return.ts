import { isUuid } from "../utils/uuid.js";

export const loginFailures = ["expired", "cancelled", "denied", "start-bot", "try-again"] as const;
export type LoginFailure = typeof loginFailures[number];

/** OAuth may return to the chat, an identified conversation, or the admin dashboard. */
export function loginReturnPath(requested: string): string {
  if (requested === "/chat" || requested.startsWith("/chat?")) requested = "/chat/" + requested.slice(5);
  if (requested === "/" || requested === "/chat/" || requested === "/admin") return requested;
  const base = requested.startsWith("/chat/?") ? "/chat/" : "/";
  if (!requested.startsWith(base + "?")) return "/";
  const query = new URLSearchParams(requested.slice(base.length + 1));
  const threads = query.getAll("thread");
  const thread = threads[0];
  if (query.get("view") === "kashka") {
    const selected = threads.length === 1 && isUuid(thread) ? `&thread=${thread}` : "";
    return `${base}?view=kashka${selected}`;
  }
  if (threads.length !== 1 || !isUuid(thread)) return base;
  const browser = query.getAll("browser");
  const action = browser.length === 1 && /^[1-9]\d{0,15}$/.test(browser[0]) ? `&browser=${browser[0]}` : "";
  return `${base}?thread=${thread}${action}`;
}
