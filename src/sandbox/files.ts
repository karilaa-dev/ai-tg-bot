import { autoRetry } from "@grammyjs/auto-retry";
import { Api } from "grammy";
import type { AppConfig } from "../config.js";
import type { Repos } from "../db/repos/index.js";
import type { FileResolver } from "../files/resolver.js";
import { downloadTelegramFile } from "../files/telegram.js";
import type { Logger } from "../logger.js";
import type { WebFileSourceAdapter } from "../web/file-source.js";

export interface RuntimeInput {
  config: AppConfig;
  repos: Repos;
  logger?: Logger;
  downloadTelegramBytes?: (fileId: string, signal?: AbortSignal) => Promise<Buffer>;
  webFileSource?: Pick<WebFileSourceAdapter, "fetch">;
  fileResolver?: FileResolver;
}

export function fileMaterializer(input: RuntimeInput) {
  const { config } = input;
  const api = new Api(config.BOT_TOKEN);
  api.config.use(autoRetry());
  return {
    ...input,
    requestTimeoutMs: config.SANDBOX_PROVIDER === "modal" ? config.MODAL_REQUEST_TIMEOUT_MS : config.E2B_REQUEST_TIMEOUT_MS,
    downloadTelegramBytes: input.downloadTelegramBytes ?? (async (fileId: string, signal?: AbortSignal) =>
      (await downloadTelegramFile({ api, config, fileId, signal })).bytes),
  };
}
