import path from "node:path";

export const SANDBOX_WORKSPACE = "/home/user/workspace";
export const SANDBOX_TELEGRAM_FILES = "/home/user/telegram-files";
export const SANDBOX_FILE_SOURCES = "/home/user/.ai-tg-bot/file-sources";
export const SANDBOX_RUNTIME_TMP = "/tmp/ai-tg-bot";
export const SANDBOX_CONTROL_TMP = "/tmp/ai-tg-bot-control";

export function sandboxWorkingDirectory(virtualPath: string): string {
  const normalized = normalizeVirtualPath(virtualPath);
  if (normalized === "/") return SANDBOX_WORKSPACE;
  if (isSameOrDescendant(normalized, SANDBOX_WORKSPACE)) return normalized;
  if (isSameOrDescendant(normalized, SANDBOX_TELEGRAM_FILES)) return normalized;
  return path.posix.join(SANDBOX_WORKSPACE, normalized);
}

export function sandboxWorkspaceFile(virtualPath: string): string {
  const normalized = normalizeVirtualPath(virtualPath);
  const candidate = isSameOrDescendant(normalized, SANDBOX_WORKSPACE)
    ? normalized
    : path.posix.join(SANDBOX_WORKSPACE, normalized);
  if (!isSameOrDescendant(candidate, SANDBOX_WORKSPACE)) {
    throw new Error("created file must be inside /home/user/workspace");
  }
  return candidate;
}

function normalizeVirtualPath(value: string): string {
  const normalized = path.posix.normalize(value);
  if (!normalized.startsWith("/")) throw new Error("path must be absolute");
  return normalized;
}

export function isSameOrDescendant(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}
