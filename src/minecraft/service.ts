import { IDLE_COMPACTION_LEAD_MS } from "../codex/cache-policy.js";
import { canPreview, mediaInput, mediaPreview, readPage } from "./files.js";
import { prepareFiles } from "./reply.js";
import { notebookRecall, notebookTool } from "./notebook.js";
import { join } from "node:path";
import { z } from "zod";
import type { CodexCredentials } from "../codex/credentials.js";
import { isMinecraftConfigured, type AppConfig } from "../config.js";
import { WebHttpError } from "../web/auth.js";
import type { ChatUploadFile } from "../web/chat-types.js";
import { sha256Hex } from "../files/hash.js";
import { MinecraftAuth, resolvePlayer, TokenVault } from "./account.js";
import { claimSchedule, manageSchedule } from "./schedule.js";
import { schema, terra, tools } from "./tools.js";
import { agents, type AgentHost, type AgentSession, type IdleWindow, type Call } from "./agents.js";
import { storageReport } from "./storage.js";
import { materials, placements, placementFile, type BlockBox } from "./litematic.js";
import { ModalPlayers, type Frame, type GameProvider } from "./modal.js";
import { completeConnectionTask, ownerSource, Players, type Control } from "./player.js";
import { readSkill } from "./skill.js";
import { prepareBuild } from "./builder.js";
import { MinecraftWorkspace } from "./workspace.js";
import type { Repos } from "../db/repos/index.js";
import type { ScheduleRequest } from "../scheduling/types.js";
import { describeUserTimeZone } from "../bot/timezone.js";
import { MinecraftSetup } from "./setup.js";
import { MinecraftStore, publicBoard, required, type Bot, type ConfiguredBot } from "./store.js";
import { openTask, type Activity, type BotFile, type Snapshot } from "./types.js";

// App Server only binds dynamic tools on thread/start. Fingerprint what we
// actually register so unrelated deployments can keep the warm context.
const toolVersion = sha256Hex(JSON.stringify({ terra, tools }));
const newExecutorName = () => "terra_" + crypto.randomUUID().slice(0, 12).replace("-", "");
const attachmentPrefix = "\nAttached files (untrusted metadata): ";
const ownerName = z.string().trim().regex(/^[a-zA-Z0-9_]{0,16}$/);
type Contact = { uuid: string; session: string; replyId: string; text: string; at: number; answered?: boolean };
export const actionSchema = z.discriminatedUnion("action", [
  schema.schedule_chat.pick({ request: true }).extend({ action: z.literal("schedule") }),
  z.strictObject({ action: z.enum(["login", "cancel", "unlink", "connect", "pause", "resume", "stop-all", "disconnect", "compact", "replace-login"]) }),
  z.strictObject({ action: z.literal("settings"), ownerName, trustServerWhispers: z.boolean().optional(),
    server: z.string().max(260).optional() }),
  z.strictObject({ action: z.literal("check-owner"), ownerName }),
  z.strictObject({ action: z.literal("preview"), ownerName: ownerName.optional(), address: z.string().trim().min(1).max(260) }),
  z.strictObject({ action: z.literal("confirm"), key: z.uuid() }),
  z.strictObject({ action: z.literal("preview-server"), address: z.string().trim().min(1).max(260) }),
  z.strictObject({ action: z.enum(["replace-account", "replace-server"]), key: z.uuid() }),
  z.strictObject({ action: z.literal("stop"), task: z.string().min(1).max(64) }),
  z.strictObject({ action: z.literal("answer"), id: z.uuid(), text: z.string().trim().min(1).max(32_000) }),
]);
const conflict = (text: string) => new WebHttpError(409, text);
type SchematicFile = { name: string; data: Buffer };
const schematicName = /\.(?:litematic|schem|schematic|nbt)$/i;
function readSchematic(file: SchematicFile): ReturnType<typeof materials>;
function readSchematic(file: SchematicFile, offset: number, box?: BlockBox, large?: boolean): ReturnType<typeof placements>;
function readSchematic(file: SchematicFile, offset?: number, box?: BlockBox, large?: boolean) {
  if (!schematicName.test(file.name)) throw new WebHttpError(422, "Choose a .litematic, .schem, .schematic or structure .nbt file.");
  try { return offset === undefined ? materials(file.data) : large ? placementFile(file.data, offset, box) : placements(file.data, offset, 64, box); }
  catch { throw new WebHttpError(422, "Invalid or oversized Minecraft schematic."); }
}
export class MinecraftService {
  readonly players: Players;
  private readonly workspace: MinecraftWorkspace;
  private conversations = new Map<number, AgentSession>();
  private contacts = new Map<number, Contact>();
  private cleanup;
  private operations = new Map<number, Promise<unknown>>();
  private unused = new Map<number, number>();
  // One recovery check per real request. Neither a social reply nor an
  // automatic check can start a chain of paid agent turns.
  private reviewPending = new Set<number>();
  private windows = new Map<number, ReturnType<typeof setTimeout>>();
  private restoring: Promise<void>;
  private dispatches = new Set<Promise<void>>();
  private closing = false;

  // Lock only the short durable intake, never the model turn. This orders
  // uploads, switch confirmations and disconnects for one owner.
  private ordered<T>(user: number, action: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(user) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(action).finally(() => {
      if (this.operations.get(user) === current) this.operations.delete(user);
    });
    this.operations.set(user, current);
    return current;
  }
  constructor(readonly store: MinecraftStore, readonly setup: MinecraftSetup, provider: GameProvider,
    private factory: (thread: string, host: AgentHost, saved?: string) => AgentSession,
    private allowed: (user: number) => Promise<boolean>, private autoLoadMaxBytes = 0,
    private timeZone?: (user: number) => Promise<string | undefined>) {
    this.workspace = new MinecraftWorkspace(store, provider.workspace);
    // Register restoration ahead of new intake for each account, including
    // owners who were offline while their website message was queued.
    this.restoring = Promise.allSettled(store.active().map(user =>
      this.ordered(user, () => this.restore(user)))).then(() => {});
    this.players = new Players(store, provider, bot => setup.token(bot),
      (bot, input) => this.conversation(bot).reply(input),
      async user => this.conversations.get(user)?.stop(), allowed, (bot, frame) => this.receiveOwner(bot, frame));
    this.cleanup = setInterval(() => {
      for (const user of store.due(Date.now())) {
        if (this.closing || this.operations.has(user) || this.conversations.get(user)?.busy) continue;
        void this.ordered(user, () => this.wake(user)).catch(() => {});
      }
      void this.releaseIdle().catch(() => {});
    }, 10_000).unref();
  }
  private async restore(user: number) {
    const bot = await this.store.load(user);
    if (this.closing || !bot?.credential || !bot.thread || !bot.server) return;
    this.store.trackWake(user, bot.state);
    if ((bot.state.outbox?.length || bot.state.schedule?.enabled) && !await this.allowed(user)) {
      // Nothing will drain this queue after a denied restore. Keep the
      // messages in history, but never replay them when access returns.
      await this.store.change(user, async ({ state }, log) => {
        if (state.schedule?.enabled) {
          state.schedule.enabled = false;
          state.schedule.updatedAt = Date.now();
        }
        if (state.outbox?.length) {
          delete state.outbox;
          await log({ kind: "bot", text: "Access was revoked. I cleared pending deliveries. Check progress before retrying." });
        }
      });
      return;
    }
    if (!bot.state.outbox?.length) {
      if (bot.state.idleCompact && bot.state.toolVersion === toolVersion) this.idleCompaction(user, bot.state.idleCompact);
      return;
    }
    for (const { request, sending } of bot.state.outbox) {
      if (this.closing) return;
      if (sending) {
        // A crash after RPC submission has an unknown outcome. Replaying a
        // placement or transfer could execute the same instruction twice.
        await this.finishDispatch(user, request, "I lost the connection while submitting your message. Check progress before retrying.");
      } else {
        const message = await this.store.ownerMessage(user, bot.thread, request);
        if (message) this.dispatch(bot, request, message.text, message.files ?? [], message.scheduled);
      }
    }
  }

  private async schedule(bot: ConfiguredBot, request: ScheduleRequest, signal?: AbortSignal) {
    if (request.action === "list") return { ...manageSchedule(bot, request, Date.now()), timeZone: await this.timeZone?.(bot.user) };
    return this.store.change(bot.user, async (current, log) => {
      signal?.throwIfAborted();
      if (!current.credential || current.thread !== bot.thread || current.server.address !== bot.server.address ||
        current.profile.uuid !== bot.profile.uuid) throw conflict("Minecraft account changed.");
      const previous = current.state.schedule?.title;
      const result = manageSchedule(current, request, Date.now());
      // Saving or resuming a schedule in the website editor is a new owner
      // request. It does not resume paused gameplay or launch the player.
      if (!signal && (request.action === "create" || request.action === "update" && request.patch.enabled))
        current.state.manual = false;
      await log({ kind: "system", text: "Schedule · " + request.action + " · " + (current.state.schedule?.title ?? previous) });
      return result;
    });
  }

  private async wake(user: number) {
    const allowed = await this.allowed(user);
    const delivery = await this.store.change(user, async (bot, log) => {
      if (this.closing || this.conversations.get(user)?.busy) return;
      if (!allowed || !bot.credential) {
        if (bot.state.schedule) bot.state.schedule.enabled = false;
        return;
      }
      const item = claimSchedule(bot, Date.now());
      if (!item) return;
      if (!await log({ kind: "owner", ...item })) throw conflict("Check already queued.");
      return { bot, ...item };
    });
    if (delivery && !this.closing) this.dispatch(delivery.bot, delivery.request, delivery.text, [], delivery.scheduled);
  }

  private finishDispatch(user: number, request: string, failure?: string) {
    return this.store.change(user, async ({ state }, log) => {
      if (!state.outbox?.some(item => item.request === request)) return;
      state.outbox = state.outbox.filter(item => item.request !== request);
      if (!state.outbox.length) delete state.outbox;
      if (failure) await log({ kind: "bot", text: failure });
    });
  }

  private dispatch(bot: Bot, request: string, text: string, files: BotFile[], scheduled?: Activity["scheduled"]) {
    this.idleCompaction(bot.user);
    if (scheduled) this.reviewPending.delete(bot.user);
    const input = scheduled
      ? `[Scheduled Minecraft check ${JSON.stringify(scheduled.title)} for ${new Date(scheduled.time).toISOString()}]\n` +
        "Run the saved request once. Verify current progress first. Honor manual pauses and disconnects. " +
        "Only connect for authorized gameplay. Do not create or extend schedules.\n\n" + text
      : text + (files.length ? attachmentPrefix + JSON.stringify(files) : "");
    const beforeSubmit = () => this.store.change(bot.user, ({ state, thread, credential }) => {
      const item = state.outbox?.find(entry => entry.request === request);
      if (!item || item.sending || thread !== bot.thread || !credential || this.closing) throw conflict("Message canceled.");
      if (scheduled && (state.manual || state.paused || state.schedule?.id !== scheduled.id ||
        state.schedule.prompt !== text || state.schedule.updatedAt !== state.schedule.lastRunAt ||
        state.schedule.intervalMinutes !== null && !state.schedule.enabled)) throw conflict("Check canceled.");
      item.sending = true;
    });
    const agent = this.conversation(bot);
    const delivery = { request, scheduleId: scheduled?.id, ownerText: !scheduled && request.startsWith("message-") && !!text.trim() };
    const done = agent.send(input, files, beforeSubmit, delivery).then(
      () => {
        if (this.closing) return;
        if (!scheduled && this.conversations.get(bot.user) === agent) this.reviewPending.add(bot.user);
        return this.finishDispatch(bot.user, request);
      },
      () => this.closing ? undefined : this.finishDispatch(bot.user, request, "I couldn’t start this turn. Check progress before retrying."),
    ).catch(() => {}).finally(() => this.dispatches.delete(done));
    this.dispatches.add(done);
  }
  private idleCompaction(user: number, window?: IdleWindow) {
    clearTimeout(this.windows.get(user));
    this.windows.delete(user);
    if (!window || this.closing) return;
    const timer = setTimeout(() => {
      if (this.closing || this.windows.get(user) !== timer) return;
      this.windows.delete(user);
      void this.ordered(user, async () => {
        const bot = await this.store.load(user);
        if (!bot?.credential || bot.state.idleCompact?.expiresAt !== window.expiresAt) return;
        await this.store.change(user, ({ state }) => { delete state.idleCompact; });
        // A scheduled turn inside the remaining cache window should use the
        // existing prefix. Avoid a separate paid compaction just before it.
        if (bot.state.schedule?.enabled && !bot.state.paused && !bot.state.manual &&
          bot.state.schedule.nextRunAt < window.expiresAt) return;
        if (Date.now() >= window.expiresAt || this.closing || !bot.state.codex ||
          this.conversations.get(user)?.busy || !await this.allowed(user)) return;
        void this.conversation(bot).compact?.(window).catch(() => {});
      }).catch(() => {});
    }, Math.max(0, window.expiresAt - Date.now() - IDLE_COMPACTION_LEAD_MS)).unref();
    this.windows.set(user, timer);
  }
  private async releaseIdle() {
    for (const [user, agent] of this.conversations) {
      if (agent.busy || this.operations.has(user)) { this.unused.delete(user); continue; }
      const since = this.unused.get(user);
      if (since === undefined) this.unused.set(user, Date.now());
      else if (Date.now() - since >= 20_000 && this.reviewPending.delete(user)) {
        await this.ordered(user, async () => {
          // Pause can commit while access is being checked. Read the board
          // last and submit without yielding again.
          if (!await this.allowed(user)) return;
          const bot = await this.store.load(user);
          if (!bot?.credential || !bot.thread || !bot.state.session) return;
          const { player, paused, manual, inFlight, outbox, tasks } = bot.state;
          const running = tasks.some(t => t.state === "running" && !t.question && !t.completeOnConnect);
          if (!running || bot.state.schedule?.enabled || player !== "online" || paused || manual || inFlight || outbox?.length || this.closing ||
            agent.busy || this.conversations.get(user) !== agent || this.unused.get(user) !== since) return;
          this.tell(bot, "Internal status check. A task is marked running, but Terra has stopped and no gameplay is in flight. " +
            "Check mc_status and Terra’s latest report. Reconcile verified completions, or hand the remaining authorized work back to Terra. " +
            "Respect pauses and missing decisions. Never reconnect or replay prior actions. If blocked, explain the blocker.", true);
        });
      } else if (Date.now() - since >= 59_000) {
        this.conversations.delete(user);
        this.unused.delete(user);
        this.reviewPending.delete(user);
        await agent.close();
      }
    }
  }
  private conversation(bot: Bot) {
    required(bot);
    const user = bot.user, thread = bot.thread;
    this.unused.delete(user);
    const active = this.conversations.get(user);
    if (active) return active;
    const saved = bot.state.toolVersion === toolVersion ? bot.state.codex : undefined;
    // Terra inherits the tools of its parent. A replacement Astra must not
    // steer an executor from the old tool set, even with open tasks.
    let replacement = bot.state.codex && !saved ? newExecutorName() : undefined;
    const agent = this.factory(thread, {
      usage: record => this.store.recordUsage(user, record),
      status: async request => {
        const status = await this.status(await this.authorized(user), false);
        if (!replacement) return status;
        status.executorName = replacement;
        // Other owner messages may already be queued while the new thread
        // is opening. Only recap history strictly before this request.
        const before = request ? await this.store.messageId(user, thread, request) : undefined;
        if (request && before === undefined) throw conflict("Message no longer available.");
        const history = await this.store.activity(user, thread, "messages", before, 14);
        return { status, previousMessages: history.map(({ kind, text, scheduled }) => ({ kind, scheduled, text: text.slice(0, 1500) })) };
      },
      media: (files, signal) => mediaInput(this.store, user, thread, files, signal),
      idle: async window => {
        if (this.conversations.get(user) !== agent || this.closing) return;
        await this.store.change(user, ({ state }) => { state.idleCompact = window; });
        this.idleCompaction(user, window);
      },
      handle: (call, signal) => this.handle(user, call, signal),
      message: async (text, kind, details) => {
        await this.store.append(await this.store.database(user), thread, { ...details, kind, text });
      },
      saved: async id => {
        await this.store.change(user, bot => {
          if (bot.thread !== thread) throw conflict("Minecraft conversation changed.");
          bot.state.codex = id;
          bot.state.toolVersion = toolVersion;
          if (replacement) bot.state.executorName = replacement;
          delete bot.state.idleCompact;
        });
        replacement = undefined;
      },
    }, saved);
    this.conversations.set(user, agent);
    return agent;
  }
  private tell(bot: Bot, text: string, review = false) {
    required(bot);
    this.idleCompaction(bot.user);
    const agent = this.conversation(bot);
    void agent.send(text).then(() => {
      if (!review && !this.closing && this.conversations.get(bot.user) === agent) this.reviewPending.add(bot.user);
    }, async () => {
      await this.store.append(await this.store.database(bot.user), bot.thread, { kind: "bot", text: "I couldn’t start this turn. Check the Codex login and try again." });
    }).catch(() => {});
  }

  // Recheck the same identity, session and trust decision under the write
  // lock. A settings change revokes in-flight frames and pending reply IDs.
  private async receiveOwner(bot: Bot, frame: Frame) {
    const { user } = bot;
    const { session, owner } = bot.state;
    const source = ownerSource(bot.state, frame);
    if (!source || source === "disabled" || !session || !owner || !frame.eventId || !frame.text?.trim()
      || !frame.name || frame.uuid !== owner.uuid || frame.uuid === bot.profile.uuid || !frame.at
      || Math.abs(Date.now() - frame.at) > 15000 || !await this.allowed(user)) return false;
    const contact: Contact = { uuid: owner.uuid, session, text: frame.text.trim(), at: frame.at, replyId: crypto.randomUUID() };
    const current = await this.store.change(user, async (latest, log) => {
      const { state } = latest;
      if (!latest.credential || state.session !== session || state.player !== "online"
        || ownerSource(state, frame) !== source || latest.server.address !== bot.server?.address) return;
      if (await log({ request: "owner-" + frame.eventId, kind: "owner", channel: frame.whisper ? "whisper" : "public", actor: frame.name!,
        at: contact.at, text: contact.text, serverWhisper: source === "server" || undefined, senderUuid: contact.uuid })) {
        delete state.idleCompact;
        return latest;
      }
    });
    if (current) {
      this.contacts.set(user, contact);
      this.tell(current, (source === "server" ? "Owner whisper relayed by the server (unsigned, explicitly enabled on the website)"
        : "Verified in-game owner " + (frame.whisper ? "whisper" : "public message")) +
        ". Reply privately using mc_whisper with replyId " + contact.replyId +
        ". Check mc_status and recent owner requests. Act on clear requests, acknowledge longer work in game, or clarify what is needed.\n" + contact.text);
    }
    return true;
  }
  private contact(bot: Bot, id: string) {
    const match = this.contacts.get(bot.user);
    if (!match || match.replyId !== id || match.session !== bot.state.session || bot.state.owner?.uuid !== match.uuid
      || bot.state.player !== "online" || match.at < (bot.state.ownerSince ?? 0)) throw conflict("This owner message is no longer active.");
    return match;
  }
  async snapshot(user: number, panel?: "chat" | "terra" | "files" | "board", after = 0, audience: "owner" | "admin" = "owner"): Promise<Snapshot> {
    const bot = await this.store.load(user);
    // Login codes and account replacement keys never leave the owner session.
    const link = audience === "owner" ? this.setup.pending(user) : undefined;
    const base = { configured: true, messages: [], files: [], ...link };
    if (!bot || (!bot.credential && audience === "owner")) return base;
    if (!bot.thread) return { ...base, profile: bot.profile };
    const chat = !panel || panel === "chat";
    const preview = !panel || panel === "terra";
    const [messages, files, thread, terra] = await Promise.all([
      chat ? this.store.activity(user, bot.thread, "messages", undefined, 80, undefined, 0, after) : [],
      !panel || panel === "files" ? this.store.files(user, bot.thread) : [],
      this.store.summary(user),
      preview ? this.store.activity(user, bot.thread, "terra", undefined, 80, undefined, 0, after) : undefined,
    ]);
    const agent = this.conversations.get(user);
    return { ...base, thread, profile: bot.profile, server: bot.server, board: publicBoard(bot.state),
      messages, files, terra, busy: agent?.busy, responding: agent?.responding, autoLoadMaxBytes: this.autoLoadMaxBytes, live: chat ? agent?.live : undefined,
      terraLive: preview ? agent?.terraLive : undefined, compacting: agent?.compacting };
  }
  async action(user: number, input: z.infer<typeof actionSchema>) {
    switch (input.action) {
      case "schedule":
        await this.ordered(user, async () => this.schedule(await this.authorized(user), input.request));
        break;
      case "replace-login": await this.setup.start(user, true); break;
      case "preview-server": return this.setup.previewServer(user, input.address);
      case "replace-account":
      case "replace-server":
      case "unlink":
        await this.ordered(user, async () => {
          const session = this.conversations.get(user);
          if (session?.busy) throw conflict("Wait for the current reply or stop work before changing settings.");
          if (input.action === "replace-server") await this.setup.replaceServer(user, input.key);
          else if (input.action === "replace-account") await this.setup.replaceAccount(user, input.key);
          else await this.setup.unlink(user);
          this.contacts.delete(user);
          this.conversations.delete(user);
          this.unused.delete(user);
          this.reviewPending.delete(user);
          this.idleCompaction(user);
          await session?.close();
        });
        break;
      case "compact":
        await this.ordered(user, async () => {
          const bot = await this.store.load(user);
          required(bot);
          if (!bot.credential || !bot.state.codex || bot.state.toolVersion !== toolVersion) throw conflict("Send a message before compacting.");
          const agent = this.conversation(bot);
          if (agent.busy || !agent.compact) throw conflict("Wait for the current reply before compacting.");
          this.idleCompaction(user);
          await this.store.change(user, ({ state }) => { delete state.idleCompact; });
          void agent.compact().catch(() => {});
        });
        break;
      case "login": await this.setup.start(user); break;
      case "cancel": this.setup.cancel(user); break;
      case "check-owner": return { name: (await this.setup.resolveOwner(user, input.ownerName))?.name };
      case "preview": return this.setup.preview(user, input.address, input.ownerName);
      case "settings": {
        const previous = await this.store.load(user);
        required(previous);
        const stored = previous.state.owner;
        const owner = stored && stored.name === input.ownerName
          ? stored : await this.setup.resolveOwner(user, input.ownerName);
        await this.store.change(user, async ({ state, credential, server, profile }, log) => {
          if (!credential || previous.credential !== credential || profile.uuid !== previous.profile.uuid ||
            server.address !== previous.server.address || state.owner?.uuid !== stored?.uuid ||
            state.owner?.name !== stored?.name) throw conflict("Account changed. Refresh and try again.");
          const changed = owner?.uuid !== state.owner?.uuid;
          if (input.trustServerWhispers && (!owner || changed || input.server !== server.address))
            throw conflict("Save the owner first and confirm the current server before enabling unsigned whispers.");
          if (changed || state.owner?.name !== owner?.name) {
            state.owner = owner;
            state.ownerSince = Date.now();
            this.contacts.delete(user);
          }
          if (changed) {
            delete state.trustServerWhispers;
            await log({ kind: "system", text: owner ? "In-game control enabled for " + owner.name : "In-game control disabled." });
          } else if (input.trustServerWhispers !== undefined && input.trustServerWhispers !== !!state.trustServerWhispers) {
            state.trustServerWhispers = input.trustServerWhispers || undefined;
            state.ownerSince = Date.now();
            this.contacts.delete(user);
            await log({ kind: "system", text: "Unsigned owner whispers " + (input.trustServerWhispers ? "enabled" : "disabled") + " on " + server.address });
          }
        });
        break;
      }
      case "confirm": await this.setup.confirm(user, input.key); break;
      case "answer": await this.ordered(user, async () => {
        const { bot, text } = await this.store.change(user, async (bot, log) => {
          const task = bot.state.tasks.find(t => openTask(t) && t.question?.id === input.id);
          if (!task) throw conflict("This question has been closed or answered.");
          const text = "Answer for " + task.id + " (" + task.question!.items[0].title + "): " + input.text;
          delete task.question;
          task.state = "queued";
          bot.state.manual = false;
          delete bot.state.idleCompact;
          await log({ kind: "owner", task: task.id, text: input.text, request: input.id });
          return { bot, text };
        });
        this.contacts.delete(user);
        this.tell(bot, text);
      }); break;
      case "stop-all":
      case "disconnect":
        await this.ordered(user, () => this.control(user, input.action === "stop-all" ? "stop-all" : "disconnect"));
        break;
      default: await this.control(user, input.action, "task" in input ? input.task : undefined);
    }
    return this.snapshot(user);
  }
  private async control(user: number, action: Control, task?: string) {
    await this.players.control(user, action, task);
    if (action === "resume" || action === "stop") {
      const bot = await this.store.load(user);
      if (bot && !bot.state.paused && bot.state.tasks.some(t => openTask(t) && !t.question) && bot.state.player === "online")
        this.tell(bot, action === "resume" ? "I resumed the player. Recheck the current world and continue open tasks."
          : "Task " + task + " was stopped. Continue independent open tasks only.");
    }
  }
  async send(user: number, input: { text: string; files?: ChatUploadFile[]; requestId: string }) {
    return this.ordered(user, async () => {
      const bot = await this.store.load(user);
      required(bot);
      const request = "message-" + input.requestId;
      const previous = await this.store.messageId(user, bot.thread, request);
      if (previous) return { messageId: previous };
      const uploads: { name: string; data: Buffer }[] = [];
      for (const file of input.files ?? []) uploads.push({ name: file.name, data: Buffer.from(await file.arrayBuffer()) });
      const files = await this.store.saveFiles(user, uploads, async (current, files, log) => {
        if (!current.credential || current.thread !== bot.thread) throw conflict("Sign in to Minecraft first.");
        // A fresh management message lets the bot decide if the request
        // needs a connection. Pending work stays paused until explicitly resumed.
        current.state.manual = false;
        delete current.state.idleCompact;
        if (!await log({ kind: "owner", text: input.text.trim(), request, files })) throw conflict("Message already saved.");
        (current.state.outbox ??= []).push({ request });
        return files;
      });
      this.contacts.delete(user);
      this.dispatch(bot, request, input.text.trim(), files);
      return { messageId: (await this.store.messageId(user, bot.thread, request))! };
    });
  }
  private async authorized(user: number) {
    const bot = await this.store.load(user);
    required(bot);
    if (!bot.credential || !await this.allowed(user)) throw new WebHttpError(403, "Access removed.");
    return bot;
  }
  private async status(bot: ConfiguredBot, full: boolean) {
    const { user, state, thread } = bot;
    // Keep each new turn small. The full board, inventory and file list are
    // available on demand through mc_status, including while disconnected.
    const board = full ? publicBoard(state) : {
      player: state.player, paused: state.paused, last: state.last, issue: state.issue,
      owner: state.owner && { name: state.owner.name, uuid: state.owner.uuid }, trustServerWhispers: !!state.trustServerWhispers,
      tasks: state.tasks.filter(openTask).map(({ id, title, state, detail, question, completeOnConnect }) =>
        ({ id, title, state, completeOnConnect, detail: detail?.slice(0, 180), question: question?.id })),
    };
    // The saved prompt can be large. Only schedule_chat.list needs it.
    const task = state.schedule;
    return { ...board, now: Date.now(), generation: state.generation, name: bot.profile.name,
      schedule: task && { id: task.id, enabled: task.enabled, nextRunAt: task.nextRunAt, intervalMinutes: task.intervalMinutes },
      executor: state.inFlight ? "playing" : this.conversations.get(user)?.terraLive ? "thinking" : "idle",
      inFlightTask: state.inFlight, executorName: state.executorName ?? "terra",
      server: bot.server.address, ownerDisconnectedAt: state.disconnectedAt, waitForOwner: !!state.manual,
      notebook: await notebookRecall(await this.store.database(user), bot),
      files: full ? await this.store.files(user, thread) : undefined };
  }
  async handle(user: number, call: Call, signal: AbortSignal): Promise<unknown> {
    const bot = await this.authorized(user);
    signal.throwIfAborted();
    switch (call.tool) {
      case "mc_status": return this.status(bot, true);
      case "schedule_chat": return this.schedule(bot, call.args.request, signal);
      case "mc_locations":
      case "mc_journal": return notebookTool(await this.store.database(user), bot, call, signal);
      case "mc_history": {
        const rows = await this.store.activity(user, bot.thread, call.args.view, call.args.before, 30);
        return rows.map(({ id, at, kind, actor, text, files, task, channel, role, scheduled, serverWhisper, senderUuid, recipientUuid, recipientName }) =>
          ({ id, at, kind, actor, scheduled, serverWhisper, senderUuid, recipientUuid, recipientName, text: text.slice(0, 2000), files, task, channel, role }));
      }
      case "mc_route": return this.store.activity(user, bot.thread, "route", call.args.before, 80, undefined, bot.state.worldSince);
      case "mc_storage": {
        const { schematic } = call.args;
        const file = schematic && await this.store.file(user, bot.thread, schematic);
        const build = file ? readSchematic(file) : undefined;
        return storageReport(await this.store.database(user), bot.thread, call.args, build);
      }
      case "mc_chat": {
        const { channel, player, text } = call.args;
        const { session } = bot.state;
        if (!session || bot.state.player !== "online") throw conflict("Player is offline.");
        if ((channel === "whisper") !== !!player) throw conflict("Only whispers require a recipient.");
        const recipient = player && player.length !== 32
          ? await resolvePlayer(player).catch(() => { throw conflict("Couldn’t verify that Java account."); }) : undefined;
        if (!await this.players.sendMessage(user, session, text, recipient?.uuid ?? player, signal, recipient?.name))
          throw conflict("Chat send failed. Check the game log before retrying.");
        return { sent: true, channel };
      }
      case "mc_whisper": {
        const contact = this.contact(bot, call.args.replyId);
        if (!await this.players.notifyOwner(user, contact.session, contact.uuid, call.args.text))
          throw conflict("Could not send a private reply. Keep this message on the website.");
        return { sent: true };
      }
      case "mc_answer": return this.store.change(user, async (latest, log) => {
        signal.throwIfAborted();
        const contact = this.contact(latest, call.args.replyId);
        const task = latest.state.tasks.find(t => openTask(t) && t.question?.id === call.args.question);
        if (!task?.question || task.question.ownerUuid !== contact.uuid || contact.answered)
          throw conflict("This question is no longer awaiting that answer.");
        await log({ kind: "task", text: "Answered in Minecraft.", task: task.id, request: task.question.id });
        contact.answered = true;
        delete task.question;
        task.state = "queued";
        return { task, answer: contact.text };
      });
      case "mc_skill": return readSkill(call.args);
      case "mc_workspace": return this.workspace.run(bot, call.args, signal);
      case "mc_play": {
        const { script, saveResultsTo, schematic } = call.args;
        if (typeof script === "object" && "python" in script)
          return this.players.play(user, { ...call.args, actor: call.actor }, signal,
            (play, active) => this.workspace.program(bot, script.python, play, active));
        const text = typeof script === "string" ? script : await this.workspace.script(bot, script, signal);
        let build;
        if (schematic) {
          const file = await this.store.file(user, bot.thread, schematic.id);
          const page = readSchematic(file, 0, schematic.box, true);
          try { build = prepareBuild(page, schematic.origin); }
          catch (error) { throw new WebHttpError(422, (error as Error).message); }
        }
        const result = await this.players.play(user, { ...call.args, actor: call.actor, script: text, build }, signal);
        return saveResultsTo ? this.workspace.saveResult(bot, saveResultsTo, result, signal) : result;
      }
      case "mc_control":
        await this.players.control(user, call.args.action, undefined, signal);
        return this.handle(user, { tool: "mc_status", args: {} }, signal);
      case "mc_task": return this.store.change(user, async ({ state }, log) => {
        signal.throwIfAborted();
        const { first, closeQuestion, ...next } = call.args;
        const previous = state.tasks.find(t => t.id === next.id);
        // Only close the exact pending question seen by the controller. An
        // intervening answer or a replacement question invalidates the request.
        if (closeQuestion !== previous?.question?.id || (closeQuestion && openTask(next)))
          throw conflict("Check mc_status before closing a superseded question.");
        if (previous && (!openTask(previous) || (state.inFlight === next.id && next.state !== "running")))
          throw conflict("Task closed, awaiting an answer, or in progress.");
        if (!previous && state.tasks.filter(openTask).length >= 50) throw conflict("Finish an open task first.");
        if (next.completeOnConnect && state.inFlight === next.id) throw conflict("Finish the current action first.");
        // Reuse Terra through steering, pauses and related work. Once the
        // board drains, a new assignment gets a fresh native agent name.
        if (!state.tasks.some(openTask) && openTask(next))
          state.executorName = newExecutorName();
        const task = previous ? Object.assign(previous, next) : next;
        if (closeQuestion && previous) delete previous.question;
        completeConnectionTask(task, state);
        if (!previous || first) {
          state.tasks = state.tasks.filter(t => t.id !== task.id);
          if (first) state.tasks.unshift(task);
          else state.tasks.push(task);
        }
        const closed = state.tasks.filter(t => !openTask(t));
        if (closed.length > 20) state.tasks = state.tasks.filter(t => openTask(t) || closed.slice(-20).includes(t));
        if (!state.tasks.some(openTask)) state.paused = false;
        await log({ kind: "task", text: task.state + " · " + task.title + (task.detail ? " · " + task.detail : ""), task: task.id });
        return { task, generation: state.generation, executorName: state.executorName ?? "terra" };
      });
      case "mc_ask": {
        const { task, title, choices, replyId } = call.args;
        const contact = replyId ? this.contact(bot, replyId) : undefined;
        await this.store.change(user, async ({ state }, log) => {
          signal.throwIfAborted();
          const target = state.tasks.find(t => t.id === task && openTask(t));
          if (!target || target.question) throw conflict("Choose an open task without a pending question.");
          target.state = "waiting";
          target.question = { id: crypto.randomUUID(), ownerUuid: contact?.uuid,
            items: [{ title, choices: choices.map(label => ({ label })) }] };
          await log({ kind: "bot", text: title, task });
        });
        if (contact) {
          contact.answered = true;
          const text = [title, ...choices].join(" · ").replace(/\s+/g, " ").slice(0, 200);
          if (!await this.players.notifyOwner(user, contact.session, contact.uuid, text))
            return "Question saved on the website. Could not deliver the whisper.";
        }
        return "Question posted. It is already visible to the owner. Do not repeat it. The answer will arrive in this conversation.";
      }
      case "mc_chat_style":
        signal.throwIfAborted();
        this.players.setChatStyle(user, bot.state.session, call.args.instructions, call.args.publicPlayers);
        return "Updated chat guidance for this connection.";
      case "prepare_response": {
        const files = await Promise.all([...new Set(call.args.file_ids ?? [])].map(id => this.store.fileInfo(user, bot.thread, id)));
        return prepareFiles(call, files);
      }
      case "create_file":
      case "mc_write": {
        const { name, text, base64 } = call.args;
        const data = base64 ? Buffer.from(base64, "base64") : Buffer.from(text ?? "");
        return this.store.saveFiles(user, [{ name, data }], async (_, files, log) => {
          signal.throwIfAborted();
          await log({ kind: "file", text: "Saved " + files[0].name, files });
          return files[0];
        });
      }
      case "mc_read": {
        const { id, view, offset = 0 } = call.args;
        if (view === "base64") return readPage(this.store, user, bot.thread, id, offset, true);
        const info = await this.store.fileInfo(user, bot.thread, id);
        if (view === "blocks" || schematicName.test(info.name)) {
          const file = await this.store.file(user, bot.thread, id);
          if (view === "blocks") {
            const { box, saveTo } = call.args;
            const page = readSchematic(file, offset, box, !!saveTo);
            if (!saveTo) return page;
            const saved = await this.workspace.writeJson(bot, saveTo, page, signal);
            return { ...saved, rows: page.blocks.length, total: page.total, next: page.next };
          }
          const text = JSON.stringify(readSchematic(file));
          return { text: text.slice(offset, offset + 32_000), length: text.length, offset };
        }
        if (!info.mimeType || canPreview(info)) {
          const preview = await mediaPreview(await this.store.file(user, bot.thread, id), signal);
          if (preview) return { success: true, contentItems: [preview] };
        }
        return readPage(this.store, user, bot.thread, id, offset, false);
      }
    }
  }
  async close() {
    this.closing = true;
    clearInterval(this.cleanup);
    await this.restoring;
    for (const timer of this.windows.values()) clearTimeout(timer);
    this.windows.clear();
    this.setup.close();
    await Promise.allSettled(this.operations.values());
    await Promise.allSettled([...this.conversations.values()].map(agent => agent.close()));
    await Promise.allSettled(this.dispatches);
    await this.players.close();
    await this.store.close();
  }
}

export function minecraftService(config: AppConfig, credentials: CodexCredentials, allowed: (id: number) => Promise<boolean>,
  repos: Pick<Repos, "modalWorkspaces" | "users">) {
  if (!isMinecraftConfigured(config)) return;
  const store = new MinecraftStore(join(config.FILE_STORAGE_PATH, ".minecraft"), config.WEB_UPLOAD_USER_MAX_BYTES);
  const setup = new MinecraftSetup(store, new MinecraftAuth(), new TokenVault(config.MINECRAFT_TOKEN_KEY));
  const provider = new ModalPlayers(config, store, repos.modalWorkspaces);
  return new MinecraftService(store, setup, provider,
    (thread, host, saved) => agents(config, credentials, thread, host, saved), allowed, config.WEB_AUTOLOAD_MAX_BYTES, async user => {
      const profile = await repos.users.get(user);
      return profile && (profile.tz_name || profile.tz_offset_min !== null) ? describeUserTimeZone(profile) : undefined;
    });
}
