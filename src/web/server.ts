import type { DeviceHub } from "../devices/hub.js";
import { liveSockets, type LiveSocket } from "./device-socket.js";
import { webFileLimits } from "../files/limits.js";
import path from "node:path";
import { readdir } from "node:fs/promises";
import { file as bunFile, serve, type BunRequest, type HTMLBundle, type Server } from "bun";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { AccessControl } from "../access/control.js";
import { ConversationError } from "../application/errors.js";
import type { FileResolver } from "../files/resolver.js";
import { SandboxConsentRequired } from "../files/source.js";
import { attachmentHeaders, downloadLimit } from "./file-response.js";
import { maxChatBodyBytes } from "./chat-upload.js";
import type { Logger } from "../logger.js";
import { ConversationRepository, WebNotFound, threadComputer } from "./repository.js";
import { WebHttpError as HttpError, requireAdminMutation } from "./auth.js";
import type { AdminDevice, AdminSession, CodexStatus } from "./admin-types.js";
import type { ChatService } from "./chat-types.js";
import { readBoundedBody, WebChatAuth, type TelegramAuthDependencies } from "./chat-auth.js";
import { browserSocket, type BrowserSocket } from "./browser-socket.js";
import { createChatRoutes, json, toolImageResponse } from "./chat-routes.js";
import { PasskeyCredentialSchema, PasskeyIdSchema, PasskeyOptionsSchema, PasskeyRenameSchema, WebPasskeys } from "./passkeys.js";
import { WebPasskeyStore } from "./passkey-store.js";
import type { ChatPasskeyPrompt } from "./chat-types.js";
import { uuid } from "./ids.js";
import type { SqlExecutor } from "../db/sql.js";
import { WebSessionStore } from "./session-store.js";
import { matchesIfNoneMatch, privateMediaHeaders } from "./http-cache.js";
import { sha256Hex } from "../files/hash.js";
import { webAssetTypes } from "./asset-types.js";
import { DownloadPool } from "./download-pool.js";
import type { TurnDraft } from "../ai/types.js";
import type { WebUserProfile } from "./types.js";

export interface WebServerOptions {
  minecraft?: import("../minecraft/service.js").MinecraftService;
  db: SqlExecutor;
  devices?: DeviceHub;
  config: Pick<AppConfig, "WEB_ENABLED" | "WEB_ADMIN_USER_IDS" | "WEB_HOST" | "WEB_PORT" | "WEB_AUTOLOAD_MAX_BYTES" | "WEB_FILE_MAX_BYTES"
    | "KASHKA_BASE_URL" | "KASHKA_API_KEY" | "SPEECH_TIMEOUT_MS"
    | "OPENROUTER_API_KEY" | "OPENROUTER_TRANSCRIPTION_MODEL" | "TRANSCRIPTION_TIMEOUT_MS"
    | "WEB_TELEGRAM_CLIENT_ID" | "WEB_TELEGRAM_CLIENT_SECRET" | "WEB_PUBLIC_URL" | "WEB_TRUSTED_PROXY_IPS" | "WEB_UPLOAD_MIN_FREE_BYTES" | "FILE_STORAGE_PATH" | "MINECRAFT_CLIENT_JAR">;
  access: AccessControl;
  repository: ConversationRepository;
  fileResolver: FileResolver;
  logger: Logger;
  browserRuntime?: Pick<import("../browserUse/runtime.js").BrowserUseRuntimeManager, "thumbnail" | "openView">;
  assetsDirectory?: string;
  development?: boolean;
  chat?: { service: ChatService; botUsername: string };
  /** The reply being written in a thread, so admins see it live as the chat does. */
  turnDraft?: (threadId: string) => TurnDraft | null;
  /** Replaces Telegram's key set and token endpoint, for tests and local previews. */
  telegramAuth?: TelegramAuthDependencies;
  codexLogin?: {
    status(): Promise<CodexStatus>;
    start(): Promise<CodexStatus>;
    cancel(): Promise<CodexStatus>;
    stop(): Promise<void>;
  };
}

const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};
const AllowedUserInput = z.object({ telegramId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();

function directoryQuery(request: Request) {
  const query = new URL(request.url).searchParams;
  const search = (query.get("q") ?? "").trim().replace(/^@/, "");
  if (search.length > 200) throw new HttpError(400, "Search is too long.");
  return { search, offset: integer(query.get("offset"), 0, true) };
}

// The same wrappers protect every API method and track work that outlives a closed socket.
export function createWebRoutes(options: WebServerOptions, shutdownSignal: AbortSignal) {
  if (!(options.config.WEB_PUBLIC_URL && options.config.WEB_TELEGRAM_CLIENT_ID && options.config.WEB_TELEGRAM_CLIENT_SECRET)) {
    throw new Error("Telegram login (WEB_TELEGRAM_CLIENT_ID, WEB_TELEGRAM_CLIENT_SECRET, WEB_PUBLIC_URL) must be configured when the website is enabled.");
  }
  // Chat and admin share durable Telegram sessions; shutdown only clears pending logins.
  const auth = new WebChatAuth(options.config, options.access, new WebSessionStore(options.db), options.telegramAuth);
  const requireAdmin = async (request: Request) => {
    if (!auth.isAdmin(await auth.requireSession(request))) throw new HttpError(403, "This Telegram account does not have admin access.");
  };
  // One instance, so a ceremony begun on either surface is answered by the same challenge store.
  const passkeyStore = new WebPasskeyStore(options.db);
  const passkeys = new WebPasskeys(options.config, passkeyStore);
  /**
   * The admin's own account, as the dashboard that sent the request knows it. Passkeys belong to an
   * account, so a dashboard left open after another account signed in must not change the new one's.
   */
  const adminAccount = async (request: Request) => {
    const userId = await auth.requireSession(request);
    if (request.headers.get("X-Admin-User") !== String(userId)) throw new HttpError(401, "Your account changed. Reload the page to continue.");
    return userId;
  };
  /** Labels the admin's passkey with their bot profile when they have one; admins need not use the bot. */
  const adminProfile = async (userId: number) => {
    try { return await options.chat?.service.profile(userId); }
    catch (error) { if (error instanceof WebNotFound || (error instanceof ConversationError && error.status === 404)) return undefined; throw error; }
  };
  const downloads = new DownloadPool();
  const tasks = new Set<Promise<Response>>();
  function guard<Path extends string>(handler: (request: BunRequest<Path>, server?: Pick<Server<unknown>, "requestIP">) => Response | Promise<Response>, publicRoute = false) {
    return (request: BunRequest<Path>, server?: Pick<Server<unknown>, "requestIP">): Promise<Response> => {
      const task = (async () => {
        try {
          if (shutdownSignal.aborted) throw new HttpError(503, "The website is stopping.");
          if (!publicRoute) await requireAdmin(request);
          if (request.method !== "GET" && request.method !== "HEAD") requireAdminMutation(request);
          const result = await handler(request, server);
          const response = publicRoute ? result : auth.refreshSession(request, result);
          return request.method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response;
        } catch (error) {
          if (request.signal.aborted) return new Response(null, { status: 499, headers });
          const status = error instanceof HttpError || error instanceof ConversationError ? error.status : error instanceof WebNotFound ? 404 : error instanceof z.ZodError ? 400 : 500;
          if (status === 500) options.logger.error("website request failed", { error: error instanceof Error ? error.name : "unknown" });
          return new Response(request.method === "HEAD" ? null : JSON.stringify({ error: error instanceof HttpError || error instanceof ConversationError ? error.message : status === 404 ? "Not found." : status === 400 ? "Invalid request." : "Could not load conversations. Try again." }), {
            status, headers: { ...headers, ...(error instanceof HttpError ? error.headers : {}), "Content-Type": "application/json" },
          });
        }
      })();
      tasks.add(task);
      void task.finally(() => tasks.delete(task));
      return task;
    };
  }
  function read<Path extends string>(handler: (request: BunRequest<Path>) => Response | Promise<Response>, publicRoute = false) {
    const handle = guard(handler, publicRoute);
    return { GET: handle, HEAD: handle };
  }
  const methodNotAllowed = () => new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
  function codexLogin() {
    if (!options.codexLogin) throw new HttpError(503, "Codex sign-in is unavailable. Restart the application and try again.");
    return options.codexLogin;
  }
  const attachment = async (request: Request & { params: { threadId: string; fileId: string } }) => {
    const url = new URL(request.url);
    const sandboxConsent = request.method === "POST" && url.searchParams.get("sandbox") === "start" && url.searchParams.get("mode") === "download";
    if (request.method === "POST" && !sandboxConsent) return methodNotAllowed();
    // The custom header requires a CORS preflight, which this server never permits.
    const fetchSite = request.headers.get("Sec-Fetch-Site");
    if (sandboxConsent && (request.headers.get("X-Conversation-Sandbox-Consent") !== "start"
      || (fetchSite && fetchSite !== "same-origin"))) throw new HttpError(403, "Sandbox consent must come from this website.");
    if (await options.repository.computer?.(uuid(request.params.threadId))) {
      throw new HttpError(403, "Open this file from the computer chat.");
    }
    const file = await options.repository.file(uuid(request.params.threadId), uuid(request.params.fileId));
    const mode = url.searchParams.get("mode") ?? "download";
    const sandbox = url.searchParams.get("sandbox");
    if (sandbox !== null && !sandboxConsent) throw new HttpError(400, "Sandbox consent requires a same-origin POST.");
    const maxBytes = downloadLimit(webFileLimits(options.config), file.size, mode);
    const mediaHeaders = (hash: string) => privateMediaHeaders(sha256Hex(JSON.stringify([
      "media-v3", hash, file.name, file.type, file.mime_type, mode,
    ])));
    const requested = request.headers.get("If-None-Match");
    const known = request.method !== "POST" && file.content_sha256 ? mediaHeaders(file.content_sha256) : undefined;
    if (known && matchesIfNoneMatch(requested, known.ETag)) return new Response(null, { status: 304, headers: { ...headers, ...known } });
    // HEAD may revalidate a known file, but never fetches a remote attachment.
    if (request.method === "HEAD") return new Response(null, { headers: { ...headers, ...known } });
    const signal = AbortSignal.any([request.signal, shutdownSignal, AbortSignal.timeout(120_000)]);
    const release = await downloads.acquire(await auth.requireSession(request), signal);
    try {
      const resolved = await options.fileResolver.resolveFile(file, signal, maxBytes, { allowSandboxStart: sandboxConsent, stopAfterRead: true });
      signal.throwIfAborted();
      if (resolved.size > maxBytes) throw new HttpError(413, "Attachment exceeds the download limit.");
      const validators = request.method === "GET" ? known ?? mediaHeaders(resolved.contentSha256) : undefined;
      if (!known && validators && matchesIfNoneMatch(requested, validators.ETag)) return new Response(null, { status: 304, headers: { ...headers, ...validators } });
      return new Response(new Uint8Array(resolved.bytes), { headers: {
        ...headers, ...validators,
        ...await attachmentHeaders(resolved.bytes, { name: file.name, mimeType: file.mime_type, kind: file.type }, mode),
      } });
    } catch (error) {
      if (error instanceof SandboxConsentRequired) return Response.json({ code: "sandbox_consent_required", error: error.message }, { status: 409, headers });
      if (error instanceof HttpError) throw error;
      options.logger.warn("website attachment unavailable", { fileId: file.id });
      throw new HttpError(502, "This attachment could not be retrieved. Try again later.");
    } finally { release(); }
  };
  const chat = createChatRoutes(options, shutdownSignal, attachment, auth, passkeys);
  function playerRead(handler: (request: Request, userId: number) => Promise<Response>) {
    return read<"/api/users/:userId/minecraft">(async request => {
      const user = await options.repository.user(integer(request.params.userId));
      const response = await handler(request, user.id);
      for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
      return response;
    });
  }
  return {
    browser: browserSocket(options, auth, shutdownSignal),
    routes: {
      ...chat.routes,
      "/api/admin/session": read(async request => {
        const userId = await auth.userId(request);
        const session: AdminSession = userId === undefined
          ? { authenticated: false, loginAvailable: auth.available, passkeyAvailable: auth.available && passkeys.available }
          : { authenticated: true, userId, admin: auth.isAdmin(userId), passkeyAvailable: passkeys.available };
        const response = Response.json(session, { headers });
        return session.authenticated ? auth.refreshSession(request, response) : response;
      }, true),
      "/api/admin/allowed-users": {
        ...read(async () => Response.json({ users: await options.access.list() }, { headers })),
        POST: guard(async request => {
          if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new HttpError(415, "Send JSON.");
          const body = await readBoundedBody(request, 4_096);
          let input: unknown;
          try { input = JSON.parse(body); }
          catch { throw new HttpError(400, "Invalid JSON."); }
          await options.access.allow(AllowedUserInput.parse(input).telegramId);
          return Response.json({ users: await options.access.list() }, { headers });
        }),
      },
      "/api/admin/allowed-users/:telegramId": {
        DELETE: guard<"/api/admin/allowed-users/:telegramId">(async request => {
          const userId = integer(request.params.telegramId);
          await options.access.revoke(userId);
          if (!auth.isAdmin(userId)) await auth.revokeSessions(userId);
          return Response.json({ users: await options.access.list() }, { headers });
        }),
      },
      // The admin's own passkeys, also for admins who never used the bot and so have no chat profile.
      // Admin access alone never opens the chat: these routes manage sign-in credentials only.
      "/api/admin/passkeys": {
        ...read(async request => Response.json(await passkeys.list(await adminAccount(request)), { headers })),
        POST: guard(async request => {
          const userId = await adminAccount(request);
          await passkeys.register(userId, PasskeyCredentialSchema.parse(await json(request)).credential);
          return Response.json(await passkeys.list(userId), { status: 201, headers });
        }),
      },
      "/api/admin/passkeys/options": { POST: guard(async request => {
        const userId = await adminAccount(request);
        PasskeyOptionsSchema.parse(await json(request));
        return Response.json(await passkeys.registrationOptions(userId, await adminProfile(userId)), { headers });
      }) },
      "/api/admin/passkeys/:passkeyId": {
        PATCH: guard<"/api/admin/passkeys/:passkeyId">(async request => {
          const userId = await adminAccount(request);
          await passkeys.rename(userId, PasskeyIdSchema.parse(request.params.passkeyId), PasskeyRenameSchema.parse(await json(request)).name);
          return Response.json(await passkeys.list(userId), { headers });
        }),
        DELETE: guard<"/api/admin/passkeys/:passkeyId">(async request => {
          const userId = await adminAccount(request);
          await passkeys.delete(userId, PasskeyIdSchema.parse(request.params.passkeyId));
          return Response.json(await passkeys.list(userId), { headers });
        }),
      },
      // The same once-per-account offer as the chat: whichever surface claims it first shows it.
      "/api/admin/passkey-prompt": { POST: guard(async request => Response.json({ offer: await passkeys.claimPrompt(await adminAccount(request)) } satisfies ChatPasskeyPrompt, { headers })) },
      "/api/admin/codex": read(async () => Response.json(await codexLogin().status(), { headers })),
      "/api/admin/codex/status": read(async () => {
        const credentialStatus = (await options.codexLogin?.status())?.credentialStatus ?? null;
        return Response.json({ credentialStatus }, { headers });
      }),
      "/api/admin/codex/login": {
        POST: guard(async () => Response.json(await codexLogin().start(), { headers })),
        DELETE: guard(async () => Response.json(await codexLogin().cancel(), { headers })),
      },
      "/api/admin/usage/refresh-prices": { POST: guard(async () => {
        const fetchedAt = await options.repository.refreshPrices();
        if (fetchedAt === null) throw new HttpError(502, "Could not refresh prices from LiteLLM. Try again.");
        return Response.json({ fetchedAt }, { headers });
      }) },
      "/api/usage": read(async request => {
        const query = new URL(request.url).searchParams;
        const days = integer(query.get("days"), 30, true);
        if (![0, 7, 30, 90].includes(days)) throw new HttpError(400, "Choose 7, 30, 90 days, or 0 for all time.");
        const userId = optionalInteger(query.get("user"));
        const threadId = query.has("thread") ? uuid(query.get("thread")) : undefined;
        const minecraftOnly = query.get("scope") === "minecraft";
        if (query.has("scope") && (!minecraftOnly || !userId || threadId)) throw new HttpError(400, "Select one Minecraft user.");
        return Response.json(await options.repository.usageReport({
          userId, threadId, days, ...(minecraftOnly && { minecraftOnly }),
        }, AbortSignal.any([request.signal, shutdownSignal])), { headers });
      }),
      "/api/users": read(async request => {
        const { search, offset } = directoryQuery(request);
        return Response.json(await options.repository.users(search, offset), { headers });
      }),
      "/api/users/:userId/minecraft": playerRead((request, user) => chat.minecraftReads.snapshot(request, user, "admin")),
      "/api/users/:userId/minecraft/textures": playerRead(chat.minecraftReads.textures),
      "/api/users/:userId/minecraft/notebook": playerRead(chat.minecraftReads.notebook),
      "/api/users/:userId/minecraft/private-players": playerRead(chat.minecraftReads.privatePlayers),
      "/api/users/:userId/minecraft/history": playerRead(chat.minecraftReads.history),
      "/api/users/:userId/minecraft/files/:id": read<"/api/users/:userId/minecraft/files/:id">(async request => {
        const user = await options.repository.user(integer(request.params.userId));
        return chat.minecraftReads.file(request, user.id);
      }),
      "/api/users/:userId/devices": read<"/api/users/:userId/devices">(async request => {
        const { search, offset } = directoryQuery(request);
        const page = await options.repository.devices(integer(request.params.userId), search, offset);
        const items = page.items.map((registration): AdminDevice => {
          const live = options.devices?.status(registration.id);
          if (!live?.online) return { ...registration, online: false };
          const { autoEnabled, fullEnabled, verified, clientVersion, codexVersion } = live;
          return { ...registration, online: true, autoEnabled, fullEnabled, verified, clientVersion, codexVersion };
        });
        return Response.json({ items, nextOffset: page.nextOffset }, { headers });
      }),
      "/api/users/:userId/memories": read<"/api/users/:userId/memories">(async request => {
        const query = new URL(request.url).searchParams;
        return Response.json(await options.repository.memories(integer(request.params.userId), integer(query.get("offset"), 0, true)), { headers });
      }),
      "/api/users/:userId/profile": read<"/api/users/:userId/profile">(async request => {
        const userId = integer(request.params.userId);
        const profile = await options.repository.profile(userId);
        const [allowed, passkeyCount] = await Promise.all([options.access.isAllowed(userId), passkeyStore.count(userId)]);
        return Response.json({ ...profile, allowed, admin: auth.isAdmin(userId),
          stats: { ...profile.stats, passkeys: passkeyCount } } satisfies WebUserProfile, { headers });
      }),
      "/api/users/:userId/threads": read<"/api/users/:userId/threads">(async request => {
        const query = new URL(request.url).searchParams;
        const page = await options.repository.threads(integer(request.params.userId), integer(query.get("offset"), 0, true));
        return Response.json({ ...page, items: page.items.map(({ device, ...thread }) =>
          ({ ...thread, computer: threadComputer(device) })) }, { headers });
      }),
      "/api/threads/:threadId/messages": read<"/api/threads/:threadId/messages">(async request => {
        const query = new URL(request.url).searchParams;
        const before = optionalInteger(query.get("before"));
        const after = optionalInteger(query.get("after"));
        if (before !== undefined && after !== undefined) throw new HttpError(400, "Use either before or after.");
        const threadId = uuid(request.params.threadId);
        return Response.json({
          ...await options.repository.history(threadId, before, after, { admin: true }),
          draft: options.turnDraft?.(threadId) ?? null,
          ...webFileLimits(options.config),
        }, { headers });
      }),
      "/api/threads/:threadId/tool-images/:imageId/:variant": read<"/api/threads/:threadId/tool-images/:imageId/:variant">(request =>
        toolImageResponse(options.repository, request.params, true)),
      "/api/threads/:threadId/files/:fileId": { ...read<"/api/threads/:threadId/files/:fileId">(attachment), POST: guard<"/api/threads/:threadId/files/:fileId">(attachment) },
    },
    fetch: (request: BunRequest) => request.method !== "GET" && request.method !== "HEAD"
      ? Promise.resolve(methodNotAllowed()) : guard(() => { throw new WebNotFound(); }, true)(request),
    async drain() { await Promise.allSettled([...tasks, chat.drain()]); },
  };
}

type AssetHandler = (request: Request) => Promise<Response>;
type AssetRoute = { GET: AssetHandler; HEAD: AssetHandler };

async function assetRoutes(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true });
  if (!entries.some(entry => entry.isFile() && entry.name === "index.html")) throw new Error("Website assets are missing. Run bun run build:web.");
  const routes: Record<string, AssetRoute> = {};
  const entryRoutes = new Map([["index.html", "/"], ["admin.html", "/admin"], ["service-worker.js", "/chat/service-worker.js"]]);
  for (const entry of entries) {
    if (!entry.isFile() || !webAssetTypes[path.extname(entry.name)]) continue;
    const filename = path.join(directory, entry.name);
    // Only content-addressed bundles are safe to reuse across releases without revalidation.
    const fingerprint = /-([a-z0-9]{8})\.[^.]+$/.exec(entry.name)?.[1];
    const cache = fingerprint ? "public, max-age=31536000, immutable" : "no-cache";
    const respond = async (request: Request) => {
      const file = bunFile(filename);
      // Hash the current bytes of stable URLs so even a same-size rebuild gets a new validator.
      const bytes = fingerprint ? undefined : await file.bytes();
      const etag = `"${bytes ? sha256Hex(bytes) : fingerprint}"`;
      const responseHeaders = { ...headers, "Cache-Control": cache, ETag: etag, "Content-Type": webAssetTypes[path.extname(entry.name)]! };
      if (matchesIfNoneMatch(request.headers.get("If-None-Match"), etag)) return new Response(null, { status: 304, headers: responseHeaders });
      const body = request.method === "HEAD" ? null : bytes ?? file;
      return new Response(body, { headers: { ...responseHeaders, "Content-Length": String(bytes?.byteLength ?? file.size) } });
    };
    const url = entryRoutes.get(entry.name) ?? `/${entry.name}`;
    routes[url] = { GET: respond, HEAD: respond };
    if (entry.name === "index.html") {
      // HTML optimizers at the edge can alter the bytes the worker verifies.
      // Serve the same public shell as inert text for the integrity check.
      const shell: AssetHandler = async request => {
        const response = await respond(request);
        response.headers.set("Content-Type", "text/plain; charset=utf-8");
        return response;
      };
      routes["/chat/shell.txt"] = { GET: shell, HEAD: shell };
    }
  }
  if (routes["/chat.webmanifest"] && !routes["/admin"]) throw new Error("Admin assets are missing. Run bun run build:web.");
  routes["/admin"] ??= routes["/"]!;
  return routes;
}

export async function startWebServer(options: WebServerOptions) {
  if (!options.config.WEB_ENABLED) return undefined;
  const controller = new AbortController();
  const api = createWebRoutes(options, controller.signal);
  const assets: Record<string, HTMLBundle | AssetRoute> = options.development
    ? { "/": (await import("./client/index.html")).default }
    : await assetRoutes(path.resolve(options.assetsDirectory ?? "dist/web"));
  if (assets["/"]) assets["/chat/"] = assets["/"];
  if (options.development && assets["/"]) assets["/admin"] = assets["/"];
  const redirect = (target: string) => {
    const respond = (request: Request) => new Response(null, {
      status: 308, headers: { ...headers, Location: target + new URL(request.url).search },
    });
    return { GET: respond, HEAD: respond };
  };
  const live = liveSockets(api.browser.websocket, options.devices, controller.signal, options.config.WEB_TRUSTED_PROXY_IPS);
  let server: Server<LiveSocket>;
  try {
    server = serve({
      hostname: options.config.WEB_HOST,
      port: options.config.WEB_PORT,
      reusePort: false,
      idleTimeout: 130,
      maxRequestBodySize: maxChatBodyBytes(options.config.WEB_FILE_MAX_BYTES),
      development: options.development ? { hmr: true, console: false } : false,
      routes: { ...assets, ...api.routes, "/admin/": redirect("/admin"), "/chat": redirect("/chat/") },
      websocket: live.websocket,
      fetch(request, server) {
        switch (new URL(request.url).pathname) {
          case "/api/chat/browser/live": return api.browser.upgrade(request, server as Server<BrowserSocket>);
          case "/api/device/live": return live.upgrade(request, server);
          default: return api.fetch(request as BunRequest);
        }
      },
      error(error) {
        options.logger.error("website response failed", { error: error.name });
        return new Response("Could not load this page.", { status: 500, headers });
      },
    });
  } catch (error) {
    throw new Error(`Could not start conversation website on ${options.config.WEB_HOST}:${options.config.WEB_PORT}: ${String(error)}`, { cause: error });
  }
  const url = new URL(server.url);
  options.logger.info("conversation website started", { url: url.toString() });
  let stopping: Promise<void> | undefined;
  return {
    url,
    stop() {
      return stopping ??= (async () => {
        controller.abort();
        await server.stop(true);
        // Closing sockets does not wait for remote download cleanup.
        await api.drain();
        await options.codexLogin?.stop();
      })();
    },
  };
}

function optionalInteger(value: string | null): number | undefined { return value === null ? undefined : integer(value); }
function integer(value: string | null, fallback?: number, allowZero = false): number {
  if (value === null && fallback !== undefined) return fallback;
  if (!value || !/^\d+$/.test(value)) throw new HttpError(400, "Invalid pagination value or ID.");
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < (allowZero ? 0 : 1)) throw new HttpError(400, "Invalid pagination value or ID.");
  return number;
}
