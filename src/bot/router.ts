import { savedQuestion } from "../application/question.js";
import { maxStoredFileBytes } from "../files/limits.js";
import { telegramTurnFrontend } from "../telegram/turnFrontend.js";
import { DraftStreamer } from "../telegram/draftStreamer.js";
import { withThreadNotFoundFallback } from "../telegram/richApi.js";
import type { AccessControl } from "../access/control.js";
import { createApplication } from "../application/runtime.js";
import { compactionDescription, compactionDuration, compactionTime, savedCompactionAction } from "../application/compactionAction.js";
import type { CompactionRun } from "../application/conversations.js";
import { telegramConversationLink } from "../telegram/conversationLink.js";
import { LocalFileStore } from "../files/localStore.js";
import { Bot, GrammyError, HttpError } from "grammy";
import { telegramRetry } from "../telegram/retry.js";
import { silentSends } from "../telegram/silent.js";
import { conversations, createConversation } from "@grammyjs/conversations";
import { sequentialize } from "@grammyjs/runner";
import type { AppConfig } from "../config.js";
import type { AppDatabase } from "../db/index.js";
import { createRepos, type Repos } from "../db/repos/index.js";
import type { Locale } from "../db/types.js";
import type { Logger } from "../logger.js";
import { handleUserText } from "./turns.js";
import { runTurn } from "../ai/agentTurnEngine.js";
import { type TurnRunner } from "../ai/types.js";
import { formatUtcOffset } from "./timezone.js";
import type { BotContext, BotServices } from "./context.js";
import { createRouterState } from "./context.js";
import { localizedCommands } from "./commands.js";
import { languageKeyboard } from "./keyboards.js";
import { Localizer } from "./i18n.js";
import { classifyFile } from "../files/ingest.js";
import { downloadTelegramFile, type TelegramFileDownloader } from "../files/telegram.js";
import { TG_DOWNLOAD_MAX_BYTES } from "../files/limits.js";
import { CodexRuntimeManager, type CodexRuntimeService } from "../codex/runtime.js";
import {
  clearInlineKeyboard,
  editOrReply,
  replyMarkdownWithThreadFallback,
  replyWithThreadFallback,
  threadExtra,
} from "./replies.js";
import { ctxLogMeta, logCallback, logCommand, messageThreadId } from "./logging.js";
import {
  cancelPendingMediaGroupsForContext,
  cancelPendingTextBurstForContext,
  cancelPendingForThread,
  enqueueUserText,
  flushPendingTextBurstForContext,
  isPlainUserText,
} from "./batching.js";
import { handleTelegramFile, stopActiveFileProcessing } from "./files.js";
import { initializeUserAndThread, isStopCommand, privateOnly } from "./auth.js";
import { sendWelcome, timezoneConversation } from "./onboarding.js";
import { FileResolver } from "../files/resolver.js";
import { TELEGRAM_CONNECTION_KEY, TelegramFileSourceAdapter } from "../files/telegramSource.js";
import { SandboxFileSourceAdapter } from "../sandbox/fileSource.js";
import { ThreadTitleCoordinator } from "./threadTitles.js";
import type { CommandRuntime } from "../sandbox/types.js";
import { audioFormat } from "../audio/transcription.js";
import { showMemories } from "./memory.js";
import { WebFileSourceAdapter } from "../web/file-source.js";

interface InstallOptions {
  config: AppConfig;
  db: AppDatabase;
  logger: Logger;
  repos?: Repos;
  access: AccessControl;
  localizer?: Localizer;
  turnRunner?: TurnRunner;
  downloadFile?: TelegramFileDownloader;
  fileResolver?: FileResolver;
  commandRuntime?: CommandRuntime;
  codex?: CodexRuntimeService;
  awaitTurnProcessingOnAccept?: boolean;
}

const moscowTimezoneOffsetMin = 180;
const moscowTimeZone = "Europe/Moscow";

export function createBot(options: InstallOptions): Bot<BotContext> {
  const bot = new Bot<BotContext>(options.config.BOT_TOKEN);
  const services = installBot(bot, options);
  return Object.assign(bot, { services });
}

export function installBot(bot: Bot<BotContext>, options: InstallOptions): BotServices {
  options.logger.info("installing bot handlers", {
    hasCustomRepos: Boolean(options.repos),
    hasCustomLocalizer: Boolean(options.localizer),
    hasCustomTurnRunner: Boolean(options.turnRunner),
    hasCodexRuntime: Boolean(options.codex),
  });
  const repos = options.repos ?? createRepos(options.db.db, options.db.search);
  const localizer = options.localizer ?? new Localizer();
  const codex = options.codex ?? new CodexRuntimeManager({
    config: options.config,
    db: options.db,
    repos,
    logger: options.logger,
    commandRuntime: options.commandRuntime,
  });
  const downloadFile = options.downloadFile ?? downloadTelegramFile;
  const fileResolver = options.fileResolver ?? new FileResolver(
    repos.files, undefined, new LocalFileStore(options.config.FILE_STORAGE_PATH, maxStoredFileBytes(options.config)),
  );
  if (!fileResolver.registry.get({ transport: "telegram", connectionKey: TELEGRAM_CONNECTION_KEY })) {
    fileResolver.registry.register(new TelegramFileSourceAdapter({
      api: bot.api,
      config: options.config,
      download: downloadFile,
    }));
  }
  if (
    options.commandRuntime
    && !fileResolver.registry.get({
      transport: "modal",
      connectionKey: options.config.SANDBOX_DEPLOYMENT_ID,
    })
  ) {
    fileResolver.registry.register(new SandboxFileSourceAdapter(options.config, options.commandRuntime));
  }
  const threadTitles = new ThreadTitleCoordinator({ repos, codex, logger: options.logger });
  fileResolver.registry.register(new WebFileSourceAdapter(options.db.db));
  const turnRunner = options.turnRunner ?? runTurn;
  const routerState = createRouterState();
  const application = createApplication({
    access: options.access,
    frontend: telegramTurnFrontend({ api: bot.api, repos, logger: options.logger, fileResolver, turnRunner,
      syncThreadActivity: (input) => threadTitles.syncActivity({ api: bot.api, ...input }),
    }),
    config: options.config,
    db: options.db,
    repos,
    logger: options.logger,
    codex,
    fileResolver,
    t: (locale, key, params) => localizer.t(locale, key, params),
    scheduleThreadTitle: (input) => threadTitles.schedule({
      api: bot.api,
      chatId: input.chatId,
      threadId: input.threadId,
    }),
    awaitProcessingOnAccept: options.awaitTurnProcessingOnAccept,
    cancelIncoming: threadId => {
      const pending = cancelPendingForThread(routerState, threadId);
      const job = routerState.activeFileJobs.get(threadId);
      job?.cancel();
      return pending || Boolean(job);
    },
  });
  const services: BotServices = { ...application, turnRunner, threadTitles,
    commandRuntime: options.commandRuntime, routerState };

  bot.api.config.use(telegramRetry());
  bot.api.config.use(silentSends());
  bot.use(async (ctx, next) => {
    ctx.services = services;
    ctx.t = (key, params) => localizer.t(ctx.user?.lang ?? ctx.from?.language_code, key, params);
    await next();
  });
  // Shutdown waits for updates that are still being handled before it closes the database.
  bot.use((_ctx, next) => routerState.intake.track("telegram update", next()));
  // Stop must bypass the update that started generation. Callback data is
  // user-controlled, so verify the private chat and owner of the exact run.
  bot.callbackQuery(/^turn:stop:([1-9]\d*)$/, async ctx => {
    const id = Number(ctx.match[1]);
    const chat = ctx.callbackQuery.message?.chat;
    if (!Number.isSafeInteger(id) || chat?.type !== "private" || ctx.from.id !== chat.id
      || !await services.access.isAllowed(ctx.from.id)) {
      await ctx.answerCallbackQuery();
      return;
    }
    const run = await services.repos.turnRuns.get(id);
    const cancelled = run?.status === "running" && run.user_id === ctx.from.id && run.chat_id === chat.id
      && await services.turnCoordinator.cancelActive(run.thread_id, id);
    const user = await services.repos.users.get(ctx.from.id);
    await ctx.answerCallbackQuery({ text: localizer.t(user?.lang, cancelled ? "draft-stopped" : "draft-stop-unavailable") });
  });
  // Native stop updates have no sender. Handle them before conversations and
  // sequentialization so they can interrupt the update that started the turn.
  bot.on("stopped_message_generation", async (ctx) => {
    const stopped = ctx.stoppedMessageGeneration;
    if (stopped.chat.type !== "private" || !await services.access.isAllowed(stopped.chat.id)) return;
    const cancelled = await DraftStreamer.stopGeneration(bot.api, stopped);
    services.logger.info("draft stop requested", {
      chatId: stopped.chat.id, topicId: stopped.message_thread_id, draftId: stopped.draft_id, cancelled,
    });
    const user = await services.repos.users.get(stopped.chat.id);
    const feedback = localizer.t(user?.lang, cancelled ? "draft-stopped" : "draft-stop-unavailable");
    await withThreadNotFoundFallback(
      { messageThreadId: stopped.message_thread_id },
      () => ctx.api.sendMessage(stopped.chat.id, feedback, { message_thread_id: stopped.message_thread_id }),
      () => ctx.api.sendMessage(stopped.chat.id, feedback),
    );
  });
  bot.use(sequentialize<BotContext>(threadSequentializationKey));
  bot.use(privateOnly);
  bot.use(initializeUserAndThread);
  bot.use(async (ctx, next) => {
    if (ctx.user && ctx.thread && !ctx.from?.is_bot
      && ((ctx.message && !isIgnoredServiceMessage(ctx.message)) || ctx.callbackQuery?.message)) {
      await ctx.services.repos.threadReads.markCurrentRead(ctx.user.tg_id, ctx.thread.id);
    }
    await next();
  });
  bot.use(conversations<BotContext, BotContext>());
  bot.use(createConversation<BotContext, BotContext>(timezoneConversation, "timezone"));
  bot.use(async (ctx, next) => {
    if (!isPlainUserText(ctx) && !isStopCommand(ctx)) {
      await flushPendingTextBurstForContext(ctx);
    }
    await next();
  });

  bot.command("start", async (ctx) => {
    logCommand(ctx, "start");
    await sendWelcome(ctx);
  });
  bot.command("help", async (ctx) => {
    logCommand(ctx, "help");
    await replyWithThreadFallback(ctx, ctx.t("help"), threadExtra(ctx.thread));
  });
  bot.command("stop", async (ctx) => {
    logCommand(ctx, "stop");
    const textStopped = cancelPendingTextBurstForContext(ctx)
      || Boolean(ctx.thread && ctx.services.routerState.intake.cancel(ctx.thread.id));
    const mediaStopped = cancelPendingMediaGroupsForContext(ctx);
    const fileStopped = await stopActiveFileProcessing(ctx, true);
    const turnStopped = ctx.thread && ctx.user ? await ctx.services.conversations.stop(ctx.user.tg_id, ctx.thread.id) : false;
    if (!textStopped && !mediaStopped && !fileStopped && !turnStopped) {
      await replyWithThreadFallback(ctx, ctx.t("stop-none"), threadExtra(ctx.thread));
    } else if (turnStopped) {
      await replyWithThreadFallback(ctx, ctx.t("turn-stopping"), threadExtra(ctx.thread));
    } else if (textStopped || mediaStopped) {
      await replyWithThreadFallback(ctx, ctx.t("turn-pending-cancelled"), threadExtra(ctx.thread));
    }
  });
  bot.command("lang", async (ctx) => {
    logCommand(ctx, "lang");
    await replyWithThreadFallback(ctx, ctx.t("lang-pick", { lang: ctx.user?.lang ?? "en" }), {
      ...threadExtra(ctx.thread),
      reply_markup: languageKeyboard(),
    });
  });
  bot.callbackQuery(/^cq:([1-9]\d*):(\d+)$/, async ctx => {
    await ctx.answerCallbackQuery();
    const thread = ctx.thread, source = ctx.callbackQuery.message;
    if (!thread || !source || source.chat.id !== ctx.from.id || thread.user_id !== ctx.from.id) return;
    const prompt = await services.repos.messages.latestInputOrQuestion(thread.id);
    if (!prompt || prompt.id !== Number(ctx.match[1]) || prompt.role !== "assistant"
      || prompt.tg_message_id !== source.message_id) return;
    const question = savedQuestion(prompt.content_json);
    if (!question || (!question.async && (await services.repos.messages.latest(thread.id))?.id !== prompt.id)) return;
    const selected = question.options[Number(ctx.match[2])];
    if (typeof selected !== "string" || !selected.trim()) return;
    await handleUserText(ctx, selected);
    await ctx.editMessageReplyMarkup().catch(() => undefined);
  });
  bot.callbackQuery(/^lang:(en|ru|uk)$/, async (ctx) => {
    const lang = ctx.match[1] as Locale;
    logCallback(ctx, "lang:set", { lang });
    if (ctx.user) {
      await ctx.services.repos.users.setLang(ctx.user.tg_id, lang);
      ctx.user = { ...ctx.user, lang };
    }
    if (ctx.chat) {
      await ctx.api.setMyCommands(localizedCommands(lang), { scope: { type: "chat", chat_id: ctx.chat.id } });
    }
    await ctx.answerCallbackQuery();
    await editOrReply(ctx, ctx.t("lang-set"));
  });
  bot.command("stream", async (ctx) => {
    logCommand(ctx, "stream");
    if (!ctx.user) return;
    const updated = await ctx.services.repos.users.toggleStream(ctx.user.tg_id);
    ctx.user = updated;
    ctx.services.logger.info("stream mode toggled", ctxLogMeta(ctx, { enabled: updated.stream_mode }));
    await replyWithThreadFallback(ctx, ctx.t(updated.stream_mode ? "stream-on" : "stream-off"), threadExtra(ctx.thread));
  });
  bot.command("memory", async (ctx) => {
    logCommand(ctx, "memory");
    if (!ctx.user) return;
    const choice = ctx.match.trim().toLowerCase();
    const view = /^view(?:\s+([1-9]\d*))?$/.exec(choice);
    if (view) {
      await showMemories(ctx, Number(view[1] ?? 1));
      return;
    }
    if (choice && choice !== "on" && choice !== "off") {
      await replyWithThreadFallback(ctx, ctx.t("memory-usage"), threadExtra(ctx.thread));
      return;
    }
    if (choice) ctx.user = await ctx.services.repos.users.setMemoryEnabled(ctx.user.tg_id, choice === "on");
    await replyWithThreadFallback(ctx, ctx.t(ctx.user.memory_enabled ? "memory-on" : "memory-off"), threadExtra(ctx.thread));
  });
  bot.callbackQuery(/^memory:page:([1-9]\d*)$/, async (ctx) => {
    logCallback(ctx, "memory:view");
    await ctx.answerCallbackQuery();
    await showMemories(ctx, Number(ctx.match[1]), true);
  });
  bot.command("timezone", async (ctx) => {
    logCommand(ctx, "timezone");
    if (!ctx.from) return;
    await ctx.conversation.enter("timezone");
  });
  bot.callbackQuery("tz:onboarding:set", async (ctx) => {
    logCallback(ctx, "timezone:onboarding:set");
    await ctx.answerCallbackQuery();
    await clearInlineKeyboard(ctx);
    await ctx.conversation.enter("timezone");
  });
  bot.callbackQuery("tz:onboarding:later", async (ctx) => {
    logCallback(ctx, "timezone:onboarding:later");
    await ctx.answerCallbackQuery();
    await clearInlineKeyboard(ctx);
    await replyMarkdownWithThreadFallback(ctx, ctx.t("tz-onboarding-later"), threadExtra(ctx.thread));
  });
  bot.callbackQuery("tz:onboarding:moscow", async (ctx) => {
    logCallback(ctx, "timezone:onboarding:moscow");
    if (!ctx.user || !ctx.from) return;
    await ctx.services.repos.users.setTimeZoneName(ctx.from.id, moscowTimeZone, moscowTimezoneOffsetMin);
    ctx.user = { ...ctx.user, tz_name: moscowTimeZone, tz_offset_min: moscowTimezoneOffsetMin };
    await ctx.answerCallbackQuery();
    await clearInlineKeyboard(ctx);
    await replyMarkdownWithThreadFallback(ctx, ctx.t("tz-direct-set", {
      label: ctx.t("tz-moscow-label"),
      offset: formatUtcOffset(moscowTimezoneOffsetMin),
    }), threadExtra(ctx.thread));
    await replyMarkdownWithThreadFallback(ctx, ctx.t("onboarding-ready"), threadExtra(ctx.thread));
  });
  bot.command("compact", async (ctx) => {
    logCommand(ctx, "compact");
    const thread = ctx.thread;
    if (!thread) return;
    const run = await ctx.services.conversations.compact(ctx.from!.id, thread.id);
    const status = await replyWithThreadFallback(ctx, ctx.t("compacting"), threadExtra(thread));
    // Report progress outside this topic's update queue so later messages are accepted meanwhile.
    void ctx.services.routerState.intake.track("compaction progress", reportCompaction(ctx, thread, run, status.message_id))
      .catch((err) => ctx.services.logger.warn("compaction progress reporting failed", ctxLogMeta(ctx, { err: String(err) })));
  });
  bot.command("fork", async (ctx) => {
    logCommand(ctx, "fork");
    const { thread, user, chat } = ctx;
    if (!thread || !user || !chat) return;
    const me = await ctx.api.getMe();
    if (!me.has_topics_enabled) {
      await replyWithThreadFallback(ctx, ctx.t("fork-need-topics"), threadExtra(thread));
      return;
    }
    // Hold this topic's later messages only until the fork point is fixed, so they
    // stay out of the fork. They are then accepted while the fork is created.
    const intake = ctx.services.routerState.intake;
    let pointFixed!: () => void;
    const fixed = new Promise<void>((resolve) => { pointFixed = resolve; });
    const forking = ctx.services.conversations.fork({ userId: user.tg_id, threadId: thread.id, origin: "telegram",
      link: telegramConversationLink(ctx.api, ctx.services.logger, true), onPointFixed: pointFixed });
    const reporting = intake.track("fork", forking.then(async (fork) => {
      ctx.services.logger.info("thread fork created", ctxLogMeta(ctx, {
        forkThreadId: fork.id,
        parentThreadId: thread.id,
        topicId: fork.topic_id,
      }));
      if (intake.stopping.aborted) return;
      if (fork.fork_point_message_id !== null && fork.fork_point_message_id > 0) {
        await ctx.services.repos.threadReads.markRead(user.tg_id, fork.id, fork.fork_point_message_id);
      }
      await replyWithThreadFallback(ctx, ctx.t("fork-created"), threadExtra(fork));
    }, async (err: unknown) => {
      ctx.services.logger.error("thread fork failed", ctxLogMeta(ctx, { err: String(err) }));
      if (intake.stopping.aborted) return;
      await replyWithThreadFallback(ctx, ctx.t("fork-failed"), threadExtra(thread));
    }).catch((err: unknown) => {
      ctx.services.logger.warn("fork result could not be reported", ctxLogMeta(ctx, { err: String(err) }));
    }));
    await Promise.race([fixed, reporting]);
  });
  bot.on(["message:video", "message:animation", "message:video_note"], async (ctx) => {
    const named = ctx.message.video ?? ctx.message.animation;
    const media = named ?? ctx.message.video_note;
    if (!media) return;
    if ((media.file_size ?? 0) > TG_DOWNLOAD_MAX_BYTES) {
      await replyWithThreadFallback(ctx, ctx.t("file-too-big"), threadExtra(ctx.thread));
      return;
    }
    await handleTelegramFile(ctx, {
      fileId: media.file_id,
      fileUniqueId: media.file_unique_id,
      name: named?.file_name ?? `${media.file_unique_id}.${named?.mime_type === "image/gif" ? "gif" : "mp4"}`,
      mime: named?.mime_type ?? "video/mp4",
      caption: ctx.message.caption,
      type: "other",
      mediaKind: "document",
      size: media.file_size,
      mediaGroupId: ctx.message.media_group_id,
    });
  });
  bot.on("message:document", async (ctx) => {
    const doc = ctx.message.document;
    ctx.services.logger.debug("document message received", ctxLogMeta(ctx, {
      name: doc.file_name ?? "file",
      mime: doc.mime_type ?? null,
      size: doc.file_size ?? null,
    }));
    if ((doc.file_size ?? 0) > TG_DOWNLOAD_MAX_BYTES) {
      ctx.services.logger.warn("document rejected; too large", ctxLogMeta(ctx, {
        name: doc.file_name ?? "file",
        size: doc.file_size ?? null,
      }));
      await replyWithThreadFallback(ctx, ctx.t("file-too-big"), threadExtra(ctx.thread));
      return;
    }
    const name = doc.file_name ?? "file";
    const type = classifyFile(name, doc.mime_type ?? "");
    await handleTelegramFile(ctx, {
      fileId: doc.file_id,
      fileUniqueId: doc.file_unique_id,
      name,
      mime: doc.mime_type,
      caption: ctx.message.caption,
      type,
      mediaKind: "document",
      size: doc.file_size,
      mediaGroupId: ctx.message.media_group_id,
      telegramRefs: [{
        fileId: doc.file_id,
        fileUniqueId: doc.file_unique_id,
        size: doc.file_size,
        primary: true,
      }],
    });
  });
  bot.on(["message:voice", "message:audio"], async (ctx) => {
    const voice = ctx.message.voice;
    const audio = ctx.message.audio;
    const media = voice ?? audio;
    if (!media) return;
    if ((media.file_size ?? 0) > TG_DOWNLOAD_MAX_BYTES) {
      await replyWithThreadFallback(ctx, ctx.t("file-too-big"), threadExtra(ctx.thread));
      return;
    }
    const mime = media.mime_type;
    const format = audioFormat("", mime);
    const name = audio?.file_name ?? (format ? `${media.file_unique_id}.${format}` : media.file_unique_id);
    await handleTelegramFile(ctx, {
      fileId: media.file_id,
      fileUniqueId: media.file_unique_id,
      name,
      mime,
      caption: ctx.message.caption,
      type: "audio",
      mediaKind: voice ? "voice" : "audio",
      size: media.file_size,
      mediaGroupId: ctx.message.media_group_id,
    });
  });
  bot.on("message:photo", async (ctx) => {
    const photo = [...ctx.message.photo].sort((a, b) => (b.width * b.height) - (a.width * a.height))[0];
    if (!photo) return;
    ctx.services.logger.debug("photo message received", ctxLogMeta(ctx, {
      size: photo.file_size ?? null,
      width: photo.width,
      height: photo.height,
    }));
    if ((photo.file_size ?? 0) > TG_DOWNLOAD_MAX_BYTES) {
      ctx.services.logger.warn("photo rejected; too large", ctxLogMeta(ctx, { size: photo.file_size ?? null }));
      await replyWithThreadFallback(ctx, ctx.t("file-too-big"), threadExtra(ctx.thread));
      return;
    }
    await handleTelegramFile(ctx, {
      fileId: photo.file_id,
      fileUniqueId: photo.file_unique_id,
      name: `${photo.file_unique_id}.jpg`,
      mime: "image/jpeg",
      caption: ctx.message.caption,
      type: "image",
      mediaKind: "photo",
      size: photo.file_size,
      mediaGroupId: ctx.message.media_group_id,
      telegramRefs: ctx.message.photo.map((size) => ({
        fileId: size.file_id,
        fileUniqueId: size.file_unique_id,
        width: size.width,
        height: size.height,
        size: size.file_size,
        primary: size.file_id === photo.file_id,
      })),
    });
  });
  bot.on("message:text", async (ctx) => {
    if (ctx.message.text.startsWith("/")) {
      ctx.services.logger.info("unknown command received", ctxLogMeta(ctx));
      await replyWithThreadFallback(ctx, ctx.t("unknown-command"), threadExtra(ctx.thread));
      return;
    }
    ctx.services.logger.debug("text message received", ctxLogMeta(ctx, { chars: ctx.message.text.length }));
    await enqueueUserText(ctx, ctx.message.text);
  });
  bot.on("message", async (ctx) => {
    if (isIgnoredServiceMessage(ctx.message)) {
      ctx.services.logger.debug("service message ignored", ctxLogMeta(ctx));
      return;
    }
    ctx.services.logger.info("unsupported message received", ctxLogMeta(ctx));
    await replyWithThreadFallback(ctx, ctx.t("file-unsupported"), threadExtra(ctx.thread));
  });

  bot.catch((err) => {
    const ctx = err.ctx as BotContext;
    const e = err.error;
    if (e instanceof GrammyError) ctx.services?.logger.error("telegram api error", ctxLogMeta(ctx, { description: e.description }));
    else if (e instanceof HttpError) ctx.services?.logger.error("telegram http error", ctxLogMeta(ctx, { error: String(e) }));
    else ctx.services?.logger.error("bot error", ctxLogMeta(ctx, { error: String(e) }));
  });

  options.logger.info("bot handlers installed");
  return services;
}

const compactionProgressMs = 3_000;
const compactionProgressEditFailures = 3;

/** Edit the status message until compaction settles; stop early when shutdown stops waiting. */
async function reportCompaction(
  ctx: BotContext,
  thread: NonNullable<BotContext["thread"]>,
  run: CompactionRun,
  statusMessageId: number,
): Promise<void> {
  const stopping = ctx.services.routerState.intake.stopping;
  const done = run.completion.then(() => "finished" as const, () => "finished" as const);
  let onStopping!: () => void;
  const stopped = new Promise<"stopped">((resolve) => {
    onStopping = () => resolve("stopped");
    if (stopping.aborted) onStopping();
    else stopping.addEventListener("abort", onStopping, { once: true });
  });
  let failedEdits = 0;
  let lastText: string | undefined;
  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const event = await Promise.race([done, stopped, new Promise<"tick">(resolve => {
        timer = setTimeout(() => resolve("tick"), compactionProgressMs);
      })]);
      clearTimeout(timer);
      if (event === "stopped" || stopping.aborted) return;
      // After repeated failures only the final status is attempted, so a broken message is not retried every few seconds.
      if (event === "tick" && failedEdits >= compactionProgressEditFailures) continue;
      const saved = await ctx.services.repos.messages.get(run.messageId);
      const action = saved && savedCompactionAction(saved.content_json);
      if (!action) {
        if (event === "finished") return;
        continue;
      }
      const description = compactionDescription(action, ctx.user?.lang ?? "en");
      const text = `${description.title} · ${compactionTime(compactionDuration(action))}${description.detail ? `\n${description.detail}` : ""}`;
      if (event === "tick" && text === lastText) continue;
      const edited = await ctx.api.editMessageText(ctx.chat!.id, statusMessageId, text).then(() => true, () => false);
      if (edited) {
        lastText = text;
        failedEdits = 0;
      } else if (event === "finished") {
        await replyWithThreadFallback(ctx, text, threadExtra(thread));
      } else {
        failedEdits += 1;
      }
      if (event === "finished") return;
    }
  } finally {
    stopping.removeEventListener("abort", onStopping);
  }
}

function threadSequentializationKey(ctx: BotContext): string | undefined {
  if (isStopCommand(ctx)) return undefined;
  if (!ctx.chat) return undefined;
  return `${ctx.chat.id}:${messageThreadId(ctx) ?? "general"}`;
}

const ignoredServiceMessageKeys = [
  "forum_topic_created",
  "forum_topic_edited",
  "forum_topic_closed",
  "forum_topic_reopened",
  "general_forum_topic_hidden",
  "general_forum_topic_unhidden",
  "message_auto_delete_timer_changed",
  "pinned_message",
] as const;

function isIgnoredServiceMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  return ignoredServiceMessageKeys.some((key) => key in message);
}
