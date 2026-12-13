import type { AppConfig } from "../config.js";

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const TG_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const MAX_TRANSCRIPTION_BYTES = 20 * 1024 * 1024;
export const MAX_CHAT_UPLOAD_FILES = 10;

// Larger text files stay available as original sandbox sources, without host indexing.
export const MAX_INDEXED_TEXT_BYTES = 256 * 1024;
export const MAX_CREATED_FILES_PER_ANSWER = 25;
export const TG_PHOTO_MAX_BYTES = 10 * 1024 * 1024;

// Local storage serves both Telegram-sized files and configured website uploads.
export function maxStoredFileBytes(config: Pick<AppConfig, "WEB_FILE_MAX_BYTES">): number {
  return Math.max(MAX_FILE_BYTES, config.WEB_FILE_MAX_BYTES);
}

export function webFileLimits(config: Pick<AppConfig, "WEB_AUTOLOAD_MAX_BYTES" | "WEB_FILE_MAX_BYTES">) {
  return {
    maxFileBytes: config.WEB_FILE_MAX_BYTES,
    autoLoadMaxBytes: Math.min(config.WEB_AUTOLOAD_MAX_BYTES, config.WEB_FILE_MAX_BYTES),
  };
}

export class FileTooLargeError extends Error {
  constructor(message = "File exceeds the configured size limit.") {
    super(message);
    this.name = "FileTooLargeError";
  }
}
