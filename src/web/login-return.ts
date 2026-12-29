import { isUuid } from "../utils/uuid.js";
import { isToyView } from "./toy-views.js";

export const loginFailures = ["expired", "cancelled", "denied", "start-bot", "try-again"] as const;
export type LoginFailure = typeof loginFailures[number];

export function desktopLogin(query: URLSearchParams) {
  const field = (name: string) => query.getAll(name).length === 1 ? query.get(name)! : "";
  if (field("desktop") !== "1") return;
  const challenge = field("challenge");
  const state = field("state");
  const port = field("port");
  // The system browser can only return to an app listening on this computer.
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge) || !/^[A-Za-z0-9_-]{43}$/.test(state)
    || !/^[1-9]\d{4}$/.test(port) || Number(port) < 32768 || Number(port) > 65535) return;
  return { challenge, state, port };
}

/** OAuth may return to the chat, an identified conversation, or the admin dashboard. */
export function loginReturnPath(requested: string): string {
  if (requested === "/chat" || requested.startsWith("/chat?")) requested = "/chat/" + requested.slice(5);
  if (requested === "/" || requested === "/chat/" || requested === "/admin") return requested;
  const base = requested.startsWith("/chat/?") ? "/chat/" : "/";
  if (!requested.startsWith(base + "?")) return "/";
  const query = new URLSearchParams(requested.slice(base.length + 1));
  const desktop = desktopLogin(query);
  if (desktop) return base + "?" + new URLSearchParams({ desktop: "1", ...desktop });
  const threads = query.getAll("thread");
  const thread = threads[0];
  const view = query.get("view");
  if (view === "settings") return base + "?view=settings";
  if (view === "computers" && query.get("setup") === "1") return base + "?view=computers&setup=1";
  if (isToyView(view)) {
    const selected = threads.length === 1 && isUuid(thread) ? `&thread=${thread}` : "";
    return `${base}?view=${view}${selected}`;
  }
  if (threads.length !== 1 || !isUuid(thread)) return base;
  const browser = query.getAll("browser");
  const action = browser.length === 1 && /^[1-9]\d{0,15}$/.test(browser[0]) ? `&browser=${browser[0]}` : "";
  return `${base}?thread=${thread}${action}`;
}
