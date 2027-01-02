import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { WebHttpError } from "../web/auth.js";
import { resolvePlayer, type MinecraftAuth, type TokenVault } from "./account.js";
import { serverStatus } from "./server.js";
import { fresh, required, type Bot, type MinecraftStore } from "./store.js";
import type { DeviceLink, Profile, ServerInfo } from "./types.js";

type Target = { thread: string; uuid: string; address: string; generation: number; linked: boolean };
type Review =
  | { kind: "setup"; uuid: string; server: ServerInfo; owner?: Profile }
  | { kind: "server"; target: Target; server: ServerInfo }
  | { kind: "account"; target: Target; profile: Profile; credential: string };
type Draft = {
  stop: AbortController; link?: DeviceLink; issue?: string;
  review?: Review & { key: string; until: number }; timer?: ReturnType<typeof setTimeout>;
};
const conflict = (message: string) => new WebHttpError(409, message);
const changed = () => conflict("Settings changed or the preview expired. Check again before saving.");
function current(bot: Bot | undefined): Target {
  required(bot);
  if (bot.state.player !== "offline" || bot.state.session || bot.state.inFlight) throw conflict("Disconnect before switching account or server.");
  return { thread: bot.thread, uuid: bot.profile.uuid, address: bot.server.address, generation: bot.state.generation, linked: !!bot.credential };
}
function supported(server: ServerInfo) {
  if (![778, 779].includes(server.protocol)) throw new WebHttpError(422, "This server must support Java 26.4 or 26.4.1.");
}

export class MinecraftSetup {
  private drafts = new Map<number, Draft>();
  constructor(private store: MinecraftStore, private auth: Pick<MinecraftAuth, "start" | "exchange" | "session">,
    private vault: TokenVault, private ping = serverStatus, private lookupOwner = resolvePlayer) {}
  pending(user: number) {
    const draft = this.drafts.get(user);
    const review = draft?.review;
    const replacement = review?.kind === "account" && review.until > Date.now()
      ? { key: review.key, profile: review.profile } : undefined;
    return { link: draft?.link, issue: draft?.issue, replacement };
  }
  cancel(user: number) {
    const draft = this.drafts.get(user);
    if (!draft) return;
    clearTimeout(draft.timer);
    draft.stop.abort();
    this.drafts.delete(user);
  }
  private expire(user: number, draft: Draft, ttl: number) {
    clearTimeout(draft.timer);
    draft.timer = setTimeout(() => {
      if (draft === this.drafts.get(user)) this.cancel(user);
    }, ttl);
    draft.timer.unref();
  }
  private begin(user: number): Draft {
    this.cancel(user);
    const draft = { stop: new AbortController() };
    this.drafts.set(user, draft);
    // Bound abandoned/failed setup as well as confirmed device-code reviews.
    this.expire(user, draft, 31 * 60000);
    return draft;
  }
  private stage(user: number, draft: Draft, review: Review) {
    if (draft !== this.drafts.get(user)) throw changed();
    const key = crypto.randomUUID();
    const ttl = 5 * 60000;
    draft.review = { ...review, key, until: Date.now() + ttl };
    this.expire(user, draft, ttl);
    return key;
  }
  async start(user: number, replace = false) {
    const draft = this.begin(user);
    try {
      const bot = await this.store.load(user);
      if (draft.stop.signal.aborted) throw conflict("Sign-in was cancelled.");
      const target = replace || bot?.thread ? current(bot) : undefined;
      if (!replace && target?.linked) throw conflict("Change the linked account in bot settings.");
      const flow = await this.auth.start(draft.stop.signal).catch(() => {
        if (draft.stop.signal.aborted) throw conflict("Sign-in was cancelled.");
        throw new WebHttpError(503, "Microsoft sign-in is unavailable. Check the client configuration.");
      });
      if (draft.stop.signal.aborted) throw conflict("Sign-in was cancelled.");
      draft.link = { code: flow.code, url: flow.url, expiresAt: flow.expiresAt };
      void this.poll(user, draft, flow, target).catch(() => {
        draft.issue = "Sign-in failed or expired. Use an account with Minecraft Java Edition.";
      }).finally(() => {
        draft.link = undefined;
        if (!draft.review && !draft.issue && draft === this.drafts.get(user)) this.cancel(user);
      });
      return draft.link;
    } catch (error) {
      if (draft === this.drafts.get(user)) this.cancel(user);
      throw error;
    }
  }
  private async poll(user: number, draft: Draft, flow: { device: string; interval: number; expiresAt: number }, target?: Target) {
    const signal = draft.stop.signal;
    let interval = flow.interval;
    while (Date.now() < flow.expiresAt) {
      await delay(interval, undefined, { signal });
      if (Date.now() >= flow.expiresAt) break;
      const result = await this.auth.exchange({ device: flow.device }, signal);
      if (typeof result === "string") {
        if (result === "slow_down") interval += 5000;
        continue;
      }
      signal.throwIfAborted();
      const { profile } = await this.auth.session(result.access, true, signal);
      signal.throwIfAborted();
      const credential = this.vault.seal(user, result.refresh);
      // A completed Microsoft flow alone must never replace a working login.
      if (target) this.stage(user, draft, { kind: "account", target, profile, credential });
      else await this.store.link(user, profile, credential);
      return;
    }
    throw new Error("Device code expired");
  }
  async token(bot: Bot) {
    const result = await this.auth.exchange({ refresh: this.vault.open(bot.user, bot.credential) });
    if (typeof result === "string") throw new Error("Refresh failed");
    // Persist rotated credentials even if a later Xbox request fails.
    const db = await this.store.database(bot.user);
    const credential = this.vault.seal(bot.user, result.refresh);
    const saved = await db.query(sql`update minecraft_bots set credential = ${credential}
      where user_id = ${bot.user} and credential = ${bot.credential} returning user_id`);
    if (!saved.length) throw new Error("Account changed");
    const session = await this.auth.session(result.access, false);
    if (session.profile.uuid !== bot.profile.uuid) throw new Error("Unexpected player");
    const profile = { ...bot.profile, name: session.profile.name };
    // Refresh can overlap sign-out. Never return a session for a replaced link.
    await db.transaction(async tx => {
      const latest = await this.store.load(bot.user, tx);
      if (latest?.credential !== credential || latest.profile.uuid !== profile.uuid) throw new Error("Account changed");
      if (latest.profile.name === profile.name) return;
      await tx.execute(sql`update minecraft_bots set profile = ${JSON.stringify(profile)} where user_id = ${bot.user}`);
      await tx.execute(sql`update toybox_threads set title = ${profile.name}, revision = revision + 1 where user_id = ${bot.user}`);
    });
    bot.profile = profile;
    return session.token;
  }
  async resolveOwner(user: number, name = "") {
    const username = name.trim();
    if (!username) return;
    if (!/^[a-zA-Z0-9_]{1,16}$/.test(username)) throw new WebHttpError(400, "Enter a Java username with up to 16 letters, digits or underscores.");
    const bot = await this.store.load(user);
    if (!bot?.credential) throw conflict("Complete account sign-in first.");
    const owner = await this.lookupOwner(username).catch(() => {
      throw new WebHttpError(422, "Couldn’t verify that Java account. Check the username and try again.");
    });
    if (owner.uuid === bot.profile.uuid) throw new WebHttpError(400, "Choose a different Java account from the bot.");
    return owner;
  }
  private async checkServer(address: string) {
    return this.ping(address).catch(e => {
      if (e instanceof WebHttpError) throw e;
      throw new WebHttpError(422, "Could not read the server status.");
    });
  }
  async preview(user: number, address: string, ownerName = "") {
    const draft = this.begin(user);
    const bot = await this.store.load(user);
    if (!bot?.credential || bot.thread) throw conflict("Complete account sign-in first.");
    const owner = await this.resolveOwner(user, ownerName);
    const server = await this.checkServer(address);
    const key = this.stage(user, draft, { kind: "setup", server, owner, uuid: bot.profile.uuid });
    return { key, server, owner };
  }
  async confirm(user: number, key: string) {
    const draft = this.drafts.get(user);
    const preview = draft?.review;
    if (preview?.kind !== "setup" || preview.key !== key || preview.until <= Date.now()) throw changed();
    supported(preview.server);
    await this.store.confirm(user, preview.uuid, preview.server, preview.owner);
    if (draft === this.drafts.get(user)) this.cancel(user);
  }
  async previewServer(user: number, address: string) {
    const draft = this.begin(user);
    const target = current(await this.store.load(user));
    if (!target.linked) throw conflict("Complete account sign-in first.");
    const server = await this.checkServer(address);
    if (target.address.toLowerCase() === server.address.toLowerCase()) throw conflict("That server is already selected.");
    const key = this.stage(user, draft, { kind: "server", target, server });
    return { key, server };
  }
  replaceAccount(user: number, key: string) { return this.apply(user, key, "account"); }
  replaceServer(user: number, key: string) { return this.apply(user, key, "server"); }
  private async apply(user: number, key: string, kind: "account" | "server") {
    const draft = this.drafts.get(user);
    const review = draft?.review;
    if (!review || review.kind !== kind || review.key !== key) throw changed();
    // Check the target and player inside the write transaction. A connection,
    // another login or a newer preview may have superseded the review screen.
    await this.store.change(user, async (bot, log, tx) => {
      const target = current(bot);
      const from = review.target;
      if (draft !== this.drafts.get(user) || draft.review !== review || review.until <= Date.now()
        || target.thread !== from.thread || target.uuid !== from.uuid || target.address !== from.address
        || target.linked !== from.linked || target.generation !== from.generation) throw changed();
      const state = bot.state;
      const server = review.kind === "server" ? review.server : bot.server;
      const profile = review.kind === "account" ? review.profile : bot.profile;
      if (review.kind === "server") supported(server);
      if (review.kind === "server" || profile.uuid !== bot.profile.uuid) {
        // Never resume an old character’s work, questions or observations as
        // another character. The long conversation and its files stay intact.
        const sameWorld = review.kind === "account";
        const keepOwner = sameWorld && state.owner?.uuid !== profile.uuid;
        bot.state = {
          ...fresh(), workspace: state.workspace, generation: state.generation + 1, ownerSince: Date.now(),
          owner: keepOwner ? state.owner : undefined,
          worldSince: sameWorld ? state.worldSince : Date.now(),
        };
        // Only the derived index is invalid. The event log retains earlier reads.
        await tx.execute(sql`delete from minecraft_storage where thread_id = ${bot.thread}
          ${sameWorld ? sql`and block in ('ender_chest','minecraft:ender_chest')` : sql``}`);
      }
      if (review.kind === "account") {
        await tx.execute(sql`update minecraft_bots set uuid = ${profile.uuid}, profile = ${JSON.stringify(profile)},
          credential = ${review.credential} where user_id = ${user}`);
      } else {
        await tx.execute(sql`update minecraft_bots set server = ${JSON.stringify(server)} where user_id = ${user}`);
      }
      await tx.execute(sql`update toybox_threads set title = ${profile.name}, revision = revision + 1,
        preview = case when preview = ${bot.server.address} then ${server.address} else preview end where id = ${bot.thread}`);
      await log({ kind: "system", text: review.kind === "server"
        ? "Server changed to " + server.address + ". Owner whispers disabled."
        : "Linked account " + profile.name + "." });
      if (draft !== this.drafts.get(user)) throw changed();
      draft.review = undefined;
    });
    if (draft === this.drafts.get(user)) this.cancel(user);
  }
  async unlink(user: number) {
    this.cancel(user);
    await (await this.store.database(user)).transaction(async tx => {
      const bot = await this.store.load(user, tx);
      if (!bot) return;
      if (!bot.thread) await tx.execute(sql`delete from minecraft_bots where user_id = ${user}`);
      else {
        current(bot);
        await tx.execute(sql`update minecraft_bots set credential = '', state = json_remove(state, '$.schedule', '$.outbox') where user_id = ${user}`);
      }
    });
    this.store.trackWake(user);
  }
  close() { for (const user of this.drafts.keys()) this.cancel(user); }
}
