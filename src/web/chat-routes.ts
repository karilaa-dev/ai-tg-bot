import { DesktopLogins } from "./desktop-login.js";
import { DeviceCallbacks } from "./device-callback.js";
import { ComputerFiles } from "./device-files.js";
import { clientDownloadCatalog, deviceVersionCatalog } from "./client-downloads.js";
import { DeviceTargetSchema } from "../devices/workspace.js";
import { locales } from "../locales.js";
import { FileTooLargeError, MAX_CHAT_UPLOAD_FILES, MAX_TRANSCRIPTION_BYTES, webFileLimits } from "../files/limits.js";
import { audioFormat, EmptyTranscriptError, InvalidAudioError, TranscriptionHttpError } from "../audio/transcription.js";
import { transcribeRecording } from "../audio/recording.js";
import { matchesIfNoneMatch, privateMediaHeaders } from "./http-cache.js";
import { createHash } from "node:crypto";
import type { BunRequest, Server } from "bun";
import { ScheduleError, ScheduleInputSchema, SchedulePatchSchema } from "../scheduling/types.js";
import { z } from "zod";
import { ConversationError } from "../application/errors.js";
import { WebHttpError } from "./auth.js";
import { chatClientAddress, ChatRateLimit, isDesktopRequest, readBoundedBody, readBoundedBytes, requireChatMutation, TelegramLoginError, WebChatAuth } from "./chat-auth.js";
import { ChatSendSchema, type ChatPasskeyPrompt, type ChatService, type ChatSession } from "./chat-types.js";
import { WebNotFound } from "./repository.js";
import { PasskeyCredentialSchema, PasskeyIdSchema, PasskeyOptionsSchema, PasskeyRenameSchema, type WebPasskeys } from "./passkeys.js";
import { KashkaChat, KashkaInput } from "./kashka.js";
import { listToyThreads } from "./toybox.js";
import { uuid } from "./ids.js";
import type { WebServerOptions } from "./server.js";

import { readChatUpload } from "./chat-upload.js";
import { uploadStorageInstance } from "./upload-budget.js";
const MAX_JSON_BYTES = 256 * 1024;
const TitleSchema = z.object({ device: DeviceTargetSchema.optional(), title: z.string().trim().min(1).refine(value => Array.from(value).length <= 128).optional() }).strict();
const SendSchema = ChatSendSchema.safeExtend({
  deviceUploads: z.array(z.uuid()).min(1).max(MAX_CHAT_UPLOAD_FILES).optional(),
}).strict();
const ForkSchema = z.object({ messageId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() }).strict();
const KashkaSpeechSchema = z.object({ revision: z.number().int().positive() }).strict();
const ReadSchema = z.object({ messageId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
const SettingsSchema = z.object({
  language: z.enum(locales).optional(),
  timeZone: z.string().trim().min(1).max(64).nullable().optional(),
  streaming: z.boolean().optional(), memoryEnabled: z.boolean().optional(),
}).strict().refine(value => Object.keys(value).length > 0, "Choose a setting to update.");
const responseHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" };

export async function toolImageResponse(repository: WebServerOptions["repository"], params: { threadId: string; imageId: string; variant: string }) {
  const variant = z.enum(["thumbnail", "full"]).parse(params.variant);
  const bytes = await repository.toolImage(uuid(params.threadId), uuid(params.imageId), variant);
  return new Response(new Uint8Array(bytes), { headers: { ...responseHeaders, "Content-Type": "image/webp" } });
}

export function createChatRoutes(options: WebServerOptions, shutdownSignal: AbortSignal,
  attachment: (request: Request & { params: { threadId: string; fileId: string } }) => Promise<Response>, auth: WebChatAuth, passkeys: WebPasskeys) {
  const downloads = clientDownloadCatalog();
  const versions = deviceVersionCatalog();
  const enrollments = new ChatRateLimit(30);
  const pairingPolls = new ChatRateLimit(300);
  const callbacks = new DeviceCallbacks();
  const desktop = new DesktopLogins();
  const devices = () => {
    if (!options.devices) throw new WebHttpError(503, "Computer connections are unavailable.");
    return options.devices;
  };
  const kashka = new KashkaChat(options.db, options.config);
  const reads = new ChatRateLimit(240);
  const writes = new ChatRateLimit(30);
  const chunks = new ChatRateLimit(900);
  const computerFiles = new ComputerFiles(options);
  let recovery: Promise<void> | undefined;
  const recoveryTimer = options.devices && setInterval(() => {
    if (recovery || shutdownSignal.aborted) return;
    recovery = computerFiles.recover(options.access, shutdownSignal)
      .catch(() => options.logger.warn("Computer upload recovery failed"))
      .finally(() => { recovery = undefined; });
  }, 60_000).unref();
  const tasks = new Set<Promise<Response>>();
  const submitting = new Set<number>();
  const transcribing = new Set<number>();
  const passkeyStarts = new ChatRateLimit(20);
  const passkeyLogins = new ChatRateLimit(20);
  const globalPasskeyLogins = new ChatRateLimit(300);
  shutdownSignal.addEventListener("abort", () => {
    pairingPolls.clear(); callbacks.clear(); enrollments.clear(); desktop.clear();
    clearInterval(recoveryTimer); chunks.clear(); computerFiles.clear();
    auth.clear(); passkeys.clear(); reads.clear(); writes.clear(); passkeyStarts.clear(); passkeyLogins.clear(); globalPasskeyLogins.clear();
  }, { once: true });
  const signedOut = (): ChatSession => ({ authenticated: false, loginAvailable: auth.available && Boolean(options.chat), passkeyAvailable: auth.available && passkeys.available });
  const address = (request: Request, server?: Pick<Server<unknown>, "requestIP">) =>
    chatClientAddress(request, server?.requestIP(request)?.address, options.config.WEB_TRUSTED_PROXY_IPS);
  const notStarted = (error: unknown) => error instanceof WebNotFound || (error instanceof ConversationError && error.status === 404);
  const service = (): ChatService => {
    if (!options.chat) throw new WebHttpError(503, "Web chat is unavailable.");
    return options.chat.service;
  };
  const session = async (request: Request): Promise<ChatSession> => {
    const userId = await auth.userId(request, "chat");
    if (userId === undefined || !options.chat || !await options.access.isAllowed(userId)) return signedOut();
    reads.take(String(userId));
    try { return { authenticated: true, user: await service().profile(userId), botUsername: options.chat.botUsername, maxFileBytes: options.config.WEB_FILE_MAX_BYTES, admin: !isDesktopRequest(request) && auth.isAdmin(userId), passkeyAvailable: !isDesktopRequest(request) && passkeys.available }; }
    catch (error) { if (notStarted(error)) return signedOut(); throw error; }
  };
  function guard<Path extends string>(handler: (request: BunRequest<Path>, server?: Pick<Server<unknown>, "requestIP">) => Promise<Response> | Response) {
    return (request: BunRequest<Path>, server?: Pick<Server<unknown>, "requestIP">): Promise<Response> => {
      const task = (async () => {
        try {
          if (shutdownSignal.aborted) throw new WebHttpError(503, "The website is stopping.");
          if (!["GET", "HEAD"].includes(request.method)) requireChatMutation(request, options.config.WEB_PUBLIC_URL);
          const result = await handler(request, server);
          const headers = new Headers(result.headers);
          for (const [key, value] of Object.entries(responseHeaders)) if (!headers.has(key)) headers.set(key, value);
          return new Response(request.method === "HEAD" ? null : result.body, { status: result.status, headers });
        } catch (error) {
          const status = request.signal.aborted ? 499 : error instanceof WebHttpError || error instanceof ConversationError || error instanceof ScheduleError ? error.status : error instanceof WebNotFound ? 404 : error instanceof z.ZodError ? 400 : 500;
          // Record the failure stage without an IP, website address, code, payload or user ID.
          if (new URL(request.url).pathname === "/api/device/pair" && status !== 429) {
            options.logger.warn("computer enrollment rejected", { status, validation: error instanceof z.ZodError });
          }
          if (status === 500) options.logger.error("web chat request failed", { error: error instanceof Error ? error.name : "unknown" });
          return new Response(request.method === "HEAD" || status === 499 ? null : JSON.stringify({ error: error instanceof WebHttpError || error instanceof ConversationError || error instanceof ScheduleError ? error.message : status === 400 ? "Invalid request." : status === 404 ? "Not found." : "Could not complete the request. Try again." }), {
            status, headers: { ...responseHeaders, ...(error instanceof WebHttpError ? error.headers : {}), "Content-Type": "application/json" },
          });
        }
      })();
      tasks.add(task);
      void task.finally(() => tasks.delete(task));
      return task;
    };
  }
  async function requireBoundSession(request: Request): Promise<number> {
    const userId = await auth.requireSession(request, "chat");
    if (request.headers.get("X-Chat-User") !== String(userId)) {
      throw new WebHttpError(401, "Your account changed. Reload the page to continue.");
    }
    return userId;
  }
  function user<Path extends string>(handler: (request: BunRequest<Path>, userId: number, chat: ChatService) => Promise<Response>, limiter?: ChatRateLimit) {
    return guard<Path>(async request => {
      const userId = await requireBoundSession(request);
      if (!await options.access.isAllowed(userId)) throw new WebHttpError(403, "This Telegram account is not allowed to use this bot.");
      const chat = service();
      (limiter ?? (request.method === "GET" || request.method === "HEAD" ? reads : writes)).take(String(userId));
      await chat.profile(userId);
      return auth.refreshSession(request, await handler(request, userId, chat));
    });
  }
  function browserUser<Path extends string>(handler: (request: BunRequest<Path>, userId: number, chat: ChatService) => Promise<Response>) {
    return user<Path>(async (request, userId, chat) => {
      if (isDesktopRequest(request)) throw new WebHttpError(403, "Confirm this operation in your browser.");
      return handler(request, userId, chat);
    });
  }
  function read<Path extends string>(handler: (request: BunRequest<Path>, userId: number, chat: ChatService) => Promise<Response>) {
    const handle = user(handler);
    return { GET: handle, HEAD: handle };
  }
  async function owned(request: Request & { params: { threadId: string } }, userId: number, chat: ChatService) {
    const id = uuid(request.params.threadId);
    await chat.requireThread(userId, id);
    return id;
  }
  const toyThreads = (toy?: string) => read(async (request, userId) => {
    const offset = integer(new URL(request.url).searchParams.get("offset"), 0);
    return Response.json(await listToyThreads(options.db, userId, offset, toy));
  });
  const sessionRead = guard(async request => {
    const current = await session(request);
    const response = Response.json(current);
    return current.authenticated ? auth.refreshSession(request, response) : response;
  });
  return {
    routes: {
      "/api/chat/session": {
        GET: sessionRead, HEAD: sessionRead,
        DELETE: guard(async request => {
          await requireBoundSession(request);
          if (isDesktopRequest(request)) {
            await auth.logoutDesktop(request);
            return Response.json(signedOut());
          }
          return Response.json(signedOut(),
            { headers: { "Set-Cookie": await auth.logout(request), "Clear-Site-Data": '"cache"' } });
        }),
      },
      "/api/auth/desktop": { GET: guard(() => Response.json({ available: auth.available && Boolean(options.chat), pkce: "S256" })) },
      "/api/chat/desktop/approve": { POST: browserUser(async (request, userId) => {
        const { challenge } = z.strictObject({ challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).parse(await json(request));
        return Response.json(desktop.approve(challenge, userId, auth.browserSessionHash(request)));
      }) },
      "/api/auth/desktop/exchange": { POST: guard(async (request, server) => {
        const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
        const { code, verifier } = z.strictObject({ code: secret, verifier: secret }).parse(await json(request));
        const proof = desktop.consume(code, verifier, address(request, server));
        const token = await auth.establishDesktopSession(request, proof.userId, proof.browserHash);
        return Response.json({ token });
      }) },
      "/api/auth/telegram/start": { GET: guard((request, server) => auth.start(request, address(request, server))) },
      // Passkey sign-in: the same access rules as Telegram, and the same durable session afterwards.
      "/api/auth/passkey/options": { POST: guard(async (request, server) => {
        if (!auth.available) throw new WebHttpError(503, "Sign-in is not available.");
        passkeyStarts.take(address(request, server));
        globalPasskeyLogins.take("all");
        return Response.json(await passkeys.loginOptions());
      }) },
      "/api/auth/passkey/verify": { POST: guard(async (request, server) => {
        if (!auth.available) throw new WebHttpError(503, "Sign-in is not available.");
        passkeyLogins.take(address(request, server));
        const userId = await passkeys.authenticate(PasskeyCredentialSchema.parse(await json(request)).credential);
        const denied = () => new WebHttpError(403, "This Telegram account is not allowed to use this bot.");
        if (!auth.isAdmin(userId)) {
          if (!await options.access.isAllowed(userId)) throw denied();
          try { await service().profile(userId); }
          catch (error) { if (notStarted(error)) throw new WebHttpError(403, "Send /start to the bot in Telegram before signing in here."); throw error; }
          if (!await options.access.isAllowed(userId)) throw denied();
        }
        return Response.json({ signedIn: true }, { headers: { "Set-Cookie": await auth.establishSession(request, userId) } });
      }) },
      "/api/auth/telegram/callback": { GET: guard(async (request, server) => {
        try {
          return await auth.callback(request, async (userId, returnTo) => {
            try { await service().profile(userId); }
            catch (error) {
              if (notStarted(error)) {
                throw new TelegramLoginError(403, "Send /start to the bot in Telegram before signing in here.", "start-bot", returnTo);
              }
              throw error;
            }
          }, address(request, server));
        } catch (error) {
          if (!(error instanceof TelegramLoginError) || request.signal.aborted) throw error;
          if (error.internalError !== undefined) {
            options.logger.error("Telegram sign-in could not be completed", { error: error.internalError instanceof Error ? error.internalError.name : "unknown" });
          }
          return auth.loginFailure(error);
        }
      }) },
      "/api/chat/toybox/threads": toyThreads(),
      "/api/chat/toybox/kashka/threads": {
        // Older clients assume every thread from this URL can be opened with Kashka.
        ...toyThreads("kashka"),
        POST: user(async (request, userId) => {
          const input = KashkaInput.parse(await json(request));
          return Response.json(await kashka.send(userId, input, AbortSignal.any([request.signal, shutdownSignal])));
        }),
      },
      "/api/chat/toybox/kashka/threads/:threadId": read<"/api/chat/toybox/kashka/threads/:threadId">(async (request, userId) =>
        Response.json(await kashka.history(userId, uuid(request.params.threadId)))),
      "/api/chat/toybox/kashka/threads/:threadId/speech": {
        POST: user<"/api/chat/toybox/kashka/threads/:threadId/speech">(async (request, userId) => {
          const { revision } = KashkaSpeechSchema.parse(await json(request));
          const signal = AbortSignal.any([request.signal, shutdownSignal]);
          const audio = await kashka.speech(userId, uuid(request.params.threadId), revision, signal);
          return new Response(new Uint8Array(audio), { headers: { "Content-Type": "audio/mpeg" } });
        }),
      },
      "/api/chat/schedules": {
        ...read(async (_request, userId, chat) => Response.json(await chat.schedules(userId))),
        POST: user(async (request, userId, chat) => Response.json(await chat.createSchedule(userId, ScheduleInputSchema.parse(await json(request))), { status: 201 })),
      },
      "/api/chat/schedules/:scheduleId": {
        PATCH: user<"/api/chat/schedules/:scheduleId">(async (request, userId, chat) =>
          Response.json(await chat.updateSchedule(userId, uuid(request.params.scheduleId), SchedulePatchSchema.parse(await json(request))))),
        DELETE: user<"/api/chat/schedules/:scheduleId">(async (request, userId, chat) => {
          await chat.deleteSchedule(userId, uuid(request.params.scheduleId)); return Response.json({ deleted: true });
        }),
      },
      // Dictation belongs to an unsent draft. Never ingest the recording or start a turn.
      "/api/chat/transcribe": { POST: user(async (request, userId) => {
        const format = audioFormat("", mediaType(request));
        if (!format) throw new WebHttpError(415, "Unsupported recording format.");
        if (transcribing.has(userId) || transcribing.size >= 3) throw new WebHttpError(429, "Transcription is busy. Try again shortly.");
        transcribing.add(userId);
        try {
          const bytes = await readBoundedBytes(request, Math.min(MAX_TRANSCRIPTION_BYTES, options.config.WEB_FILE_MAX_BYTES));
          if (!bytes.length) throw new WebHttpError(400, "The recording is empty.");
          const signal = AbortSignal.any([request.signal, shutdownSignal]);
          const { text } = await transcribeRecording(options.config, { bytes, format, signal });
          return Response.json({ text });
        } catch (error) {
          if (error instanceof WebHttpError || request.signal.aborted) throw error;
          if (error instanceof FileTooLargeError) throw new WebHttpError(413, "Recording is too large.");
          if (error instanceof InvalidAudioError) throw new WebHttpError(415, "Unsupported recording format.");
          if (error instanceof EmptyTranscriptError) throw new WebHttpError(422, error.message);
          if (error instanceof TranscriptionHttpError && error.status === 429) throw new WebHttpError(429, "Transcription is busy. Try again shortly.");
          options.logger.warn("web dictation failed", {
            format, model: options.config.OPENROUTER_TRANSCRIPTION_MODEL,
            status: error instanceof TranscriptionHttpError ? error.status : undefined,
            error: error instanceof Error ? error.name : "unknown",
          });
          throw new WebHttpError(502, "Could not transcribe the recording. Try again.");
        } finally { transcribing.delete(userId); }
      }) },
      "/api/chat/device-versions": read(async () => Response.json(await versions())),
      "/api/chat/client-downloads": read(async () => {
        try { return Response.json({ downloads: await downloads() }); }
        catch { throw new WebHttpError(503, "Client downloads are temporarily unavailable."); }
      }),
      "/api/chat/devices": read(async (_request, userId) =>
        Response.json({ devices: await options.devices?.list(userId) ?? [] })),
      "/api/chat/devices/pair": { POST: browserUser(async (request, userId) => {
        z.strictObject({ protocol: z.literal(2) }).parse(await json(request));
        return Response.json(devices().pair(userId));
      }) },
      "/api/chat/devices/:id/rename": {
        POST: user<"/api/chat/devices/:id/rename">(async (request, userId) => {
          await devices().rename(userId, uuid(request.params.id), await json(request));
          return Response.json({ ok: true });
        }),
      },
      "/api/chat/devices/:id/revoke": {
        POST: user<"/api/chat/devices/:id/revoke">(async (request, userId) => {
          await devices().revoke(userId, uuid(request.params.id));
          return Response.json({ ok: true });
        }),
      },
      "/api/chat/devices/:id/update": {
        POST: user<"/api/chat/devices/:id/update">(async (request, userId) =>
          Response.json(await devices().update(userId, uuid(request.params.id), await json(request), versions, request.signal))),
      },
      "/api/chat/devices/:id/full-access": {
        POST: user<"/api/chat/devices/:id/full-access">(async (request, userId) =>
          Response.json(await devices().warn(userId, uuid(request.params.id),
            z.strictObject({ acknowledged: z.boolean().optional() }).parse(await json(request)).acknowledged))),
      },
      "/api/chat/devices/callback": { POST: browserUser(async request => {
        callbacks.approve(await json(request));
        return Response.json({ ok: true });
      }) },
      "/api/device/callback": { POST: guard(async (request, server) => {
        if (request.headers.has("origin") || request.headers.get("x-client-protocol") !== "2") throw new WebHttpError(403, "Client required.");
        const source = address(request, server);
        pairingPolls.take(source);
        return Response.json(callbacks.receive(await json(request), source));
      }) },
      "/api/device/pair": { POST: guard(async (request, server) => {
        const protocol = request.headers.get("x-client-protocol");
        if (request.headers.has("origin") || protocol !== "2") throw new WebHttpError(403, "Client required.");
        enrollments.take(address(request, server));
        const body = await json(request);
        return Response.json(await devices().secureEnroll(body));
      }) },
      "/api/chat/threads": {
        ...read(async (request, userId, chat) => {
          const query = new URL(request.url).searchParams;
          const search = z.string().trim().max(200).parse(query.get("q") ?? "");
          return Response.json(await chat.threads(userId, integer(query.get("offset"), 0), search));
        }),
        POST: user(async (request, userId, chat) => {
          const input = TitleSchema.parse(await json(request));
          const device = input.device && await devices().prepare(userId, input.device, request.signal);
          return Response.json(await chat.createThread(userId, input.title, device), { status: 201 });
        }),
      },
      "/api/chat/threads/:threadId/browser/:messageId": read<"/api/chat/threads/:threadId/browser/:messageId">(async (request, userId, chat) => {
        const thread = await owned(request, userId, chat);
        const image = await options.browserRuntime?.thumbnail(userId, thread, integer(request.params.messageId));
        if (!image) throw new WebNotFound();
        return new Response(Buffer.from(image, "base64"), { headers: { "Content-Type": "image/jpeg" } });
      }),
      "/api/chat/threads/:threadId/messages": {
        ...read<"/api/chat/threads/:threadId/messages">(async (request, userId, chat) => {
          const threadId = await owned(request, userId, chat);
          const query = new URL(request.url).searchParams;
          const before = query.has("before") ? integer(query.get("before")) : undefined;
          const after = query.has("after") ? integer(query.get("after")) : undefined;
          if (before !== undefined && after !== undefined) throw new WebHttpError(400, "Use either before or after.");
          return conditionalJson(request, JSON.stringify({ ...await chat.history(userId, threadId, before, after), ...webFileLimits(options.config) }));
        }),
        POST: user<"/api/chat/threads/:threadId/messages">(async (request, userId, chat) => {
          const threadId = await owned(request, userId, chat);
          // Text is small, size-bounded JSON under the write rate limit, so it never waits for an upload slot.
          if (!isMultipart(request)) {
            const { deviceUploads, ...input } = await textInput(request);
            const files = deviceUploads ? { claimUploads: () => computerFiles.claim(userId, threadId, deviceUploads) } : {};
            return Response.json(await chat.send(userId, threadId, { ...input, ...files }), { status: 202 });
          }
          if (await options.repository.computer?.(threadId)) {
            throw new WebHttpError(400, "Use an encrypted transfer for computer attachments.");
          }
          if (submitting.has(userId)) throw new WebHttpError(429, "Your previous message is still being accepted. Try again shortly.", { "Retry-After": "1" });
          if (submitting.size >= 3) throw new WebHttpError(503, "Other uploads are processing. Try again shortly.");
          submitting.add(userId);
          try {
            const input = await uploadInput(request, userId, options);
            try { return Response.json(await chat.send(userId, threadId, input.value), { status: 202 }); }
            finally { await input.dispose(); }
          }
          finally { submitting.delete(userId); }
        }),
      },
      "/api/chat/threads/:threadId/stop": { POST: user<"/api/chat/threads/:threadId/stop">(async (request, userId, chat) => {
        await chat.stop(userId, await owned(request, userId, chat));
        return new Response(null, { status: 204 });
      }) },
      "/api/chat/threads/:threadId/read": { POST: user<"/api/chat/threads/:threadId/read">(async (request, userId, chat) => {
        const threadId = await owned(request, userId, chat);
        const input = ReadSchema.parse(await json(request));
        return Response.json(await chat.markRead(userId, threadId, input.messageId));
      }) },
      "/api/chat/threads/:threadId/fork": { POST: user<"/api/chat/threads/:threadId/fork">(async (request, userId, chat) => {
        const threadId = await owned(request, userId, chat);
        const input = ForkSchema.parse(await json(request));
        return Response.json(await chat.fork(userId, threadId, input.messageId), { status: 201 });
      }) },
      "/api/chat/threads/:threadId/compact": { POST: user<"/api/chat/threads/:threadId/compact">(async (request, userId, chat) => {
        return Response.json(await chat.compact(userId, await owned(request, userId, chat)), { status: 202 });
      }) },
      "/api/chat/threads/:threadId/device-files": {
        ...read<"/api/chat/threads/:threadId/device-files">(async (request, userId, chat) => {
          const threadId = await owned(request, userId, chat);
          return Response.json({ computer: Boolean(await options.repository.computer(threadId)) });
        }),
        POST: user<"/api/chat/threads/:threadId/device-files">(async (request, userId, chat) =>
          computerFiles.upload(request, userId, await owned(request, userId, chat)), chunks),
      },
      "/api/chat/threads/:threadId/tool-images/:imageId/:variant": read<"/api/chat/threads/:threadId/tool-images/:imageId/:variant">(async (request, userId, chat) => {
        await owned(request, userId, chat);
        return toolImageResponse(options.repository, request.params);
      }),
      "/api/chat/threads/:threadId/files/:fileId": {
        ...read<"/api/chat/threads/:threadId/files/:fileId">(async (request, userId, chat) => {
          const threadId = await owned(request, userId, chat);
          const device = await options.repository.computer?.(threadId);
          return device ? computerFiles.preview(request, userId, threadId, uuid(request.params.fileId), device) : attachment(request);
        }),
        POST: user<"/api/chat/threads/:threadId/files/:fileId">(async (request, userId, chat) => {
          const threadId = await owned(request, userId, chat);
          const device = await options.repository.computer?.(threadId);
          if (device) return computerFiles.preview(request, userId, threadId, uuid(request.params.fileId), device);
          writes.take(String(userId));
          return attachment(request);
        }, chunks),
      },
      "/api/chat/avatar": read(async (request, userId, chat) => {
        const avatar = await chat.avatar(userId);
        // No photo, or Telegram hides it: the client keeps showing the initial.
        if (!avatar) return new Response(null, { status: 204 });
        const validators = privateMediaHeaders(createHash("sha256").update(avatar.mime).update(avatar.bytes).digest("hex"));
        if (matchesIfNoneMatch(request.headers.get("If-None-Match"), validators.ETag)) return new Response(null, { status: 304, headers: validators });
        return new Response(new Uint8Array(avatar.bytes), { headers: { ...validators, "Content-Type": avatar.mime, "Content-Length": String(avatar.bytes.byteLength) } });
      }),
      "/api/chat/settings": {
        ...read(async (_request, userId, chat) => Response.json(await chat.settings(userId))),
        PATCH: user(async (request, userId, chat) => Response.json(await chat.updateSettings(userId, SettingsSchema.parse(await json(request))))),
      },
      "/api/chat/passkeys": {
        ...read(async (_request, userId) => Response.json(await passkeys.list(userId))),
        POST: browserUser(async (request, userId) => {
          await passkeys.register(userId, PasskeyCredentialSchema.parse(await json(request)).credential);
          return Response.json(await passkeys.list(userId), { status: 201 });
        }),
      },
      "/api/chat/passkeys/options": { POST: browserUser(async (request, userId, chat) => {
        PasskeyOptionsSchema.parse(await json(request));
        return Response.json(await passkeys.registrationOptions(userId, await chat.profile(userId)));
      }) },
      "/api/chat/passkeys/:passkeyId": {
        PATCH: browserUser<"/api/chat/passkeys/:passkeyId">(async (request, userId) => {
          await passkeys.rename(userId, PasskeyIdSchema.parse(request.params.passkeyId), PasskeyRenameSchema.parse(await json(request)).name);
          return Response.json(await passkeys.list(userId));
        }),
        DELETE: browserUser<"/api/chat/passkeys/:passkeyId">(async (request, userId) => {
          await passkeys.delete(userId, PasskeyIdSchema.parse(request.params.passkeyId));
          return Response.json(await passkeys.list(userId));
        }),
      },
      // Claims the one-time offer for the account: only the first browser to ask may show it.
      "/api/chat/passkey-prompt": { POST: browserUser(async (_request, userId) => Response.json({ offer: await passkeys.claimPrompt(userId) } satisfies ChatPasskeyPrompt)) },
      "/api/chat/memories": read(async (request, userId, chat) => Response.json(await chat.memories(userId, integer(new URL(request.url).searchParams.get("offset"), 0)))),
      "/api/chat/memories/:memoryId": { DELETE: user<"/api/chat/memories/:memoryId">(async (request, userId, chat) => {
        await chat.deleteMemory(userId, integer(request.params.memoryId, 0));
        return Response.json({ deleted: true });
      }) },
      "/api/chat/usage": read(async (request, userId, chat) => {
        const days = integer(new URL(request.url).searchParams.get("days"), 30);
        if (![0, 7, 30, 90].includes(days)) throw new WebHttpError(400, "Choose 7, 30, 90 days, or 0 for all time.");
        return Response.json(await chat.usage(userId, days, AbortSignal.any([request.signal, shutdownSignal])));
      }),
    },
    async drain() { await Promise.allSettled([...tasks, recovery]); },
  };
}

/**
 * Polling repeats identical history, so the client sends back the ETag of its
 * last copy and gets an empty 304 when nothing changed. The tag hashes the
 * whole body after authorization, so any mutation, including in-place edits,
 * produces a new tag. Responses stay no-store; only the page keeps the copy.
 */
export function conditionalJson(request: Request, body: string): Response {
  const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
  if (matchesIfNoneMatch(request.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers: { ETag: etag } });
  return new Response(body, { headers: { "Content-Type": "application/json;charset=utf-8", ETag: etag } });
}

function integer(value: string | null, fallback?: number): number {
  if (value === null && fallback !== undefined) return fallback;
  if (!value || !/^\d+$/.test(value)) throw new WebHttpError(400, "Invalid pagination value or ID.");
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < (fallback === undefined ? 1 : 0)) throw new WebHttpError(400, "Invalid pagination value or ID.");
  return number;
}
function mediaType(request: Request): string | undefined {
  return request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
}
function isMultipart(request: Request): boolean {
  return mediaType(request) === "multipart/form-data";
}
export async function json(request: Request): Promise<unknown> {
  if (mediaType(request) !== "application/json") throw new WebHttpError(415, "Send JSON.");
  const body = await readBoundedBody(request, MAX_JSON_BYTES);
  try { return JSON.parse(body); }
  catch { throw new WebHttpError(400, "Invalid JSON."); }
}
async function textInput(request: Request) {
  const input = SendSchema.parse(await json(request));
  if (!input.text.trim() && !input.deviceUploads) throw new WebHttpError(400, "Write a message or attach a file.");
  return input;
}
async function uploadInput(request: Request, userId: number, options: WebServerOptions): Promise<{ value: Parameters<ChatService["send"]>[2]; dispose(): Promise<void> }> {
  const instance = await uploadStorageInstance(options.config.FILE_STORAGE_PATH);
  const { dispose, ...value } = await readChatUpload(request, options.db, userId, options.config.WEB_UPLOAD_MIN_FREE_BYTES, instance, options.config.WEB_FILE_MAX_BYTES);
  return { value, dispose };
}
