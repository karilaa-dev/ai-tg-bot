import { newerVersion } from "../web/device-versions.js";
import { keyText, liveChannel, pairingChannel, publicPart } from "./channel.js";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { AccessControl } from "../access/control.js";
import { ConversationError } from "../application/errors.js";
import { queryOne, type SqlExecutor } from "../db/sql.js";
import { sha256Hex } from "../files/hash.js";
import { deviceIcons, fullAccessDelaySeconds, type ClientDevice, type DeviceTarget, type DeviceWorkspace } from "../web/device-types.js";
import { raceWithAbort } from "../files/cancel.js";
import type { Logger } from "../logger.js";
import { DeviceError } from "./errors.js";
import { DeviceConnection, OfflineTurns } from "./connection.js";
import { checkFolder, DeviceName, nativePath, Platform } from "./workspace.js";

type Registration = { id: string; user_id: number; name: string; platform: ClientDevice["platform"]; default_folder: string };
type Grant = { userId: number; at: number; deviceId?: string; acknowledged?: boolean; secure?: boolean };
const Enrollment = z.strictObject({
  code: z.string().regex(/^[0-9A-F]{32}$/), name: DeviceName, platform: Platform, defaultFolder: z.string().min(1).max(2048),
});
const Rename = z.strictObject({ name: DeviceName, icon: z.enum(deviceIcons).nullable().optional() });
const denied = () => new ConversationError(403, "Pairing or permission expired. Start again from the website.");
const offline = () => new DeviceError("offline");

export class DeviceHub {
  private readonly clients = new Map<string, DeviceConnection>();
  private readonly offlineTurns = new OfflineTurns();
  private readonly grants = new Map<string, Grant>();

  private readonly arrivals = new EventTarget();
  private readonly shutdown = new AbortController();

  constructor(private readonly db: SqlExecutor, private readonly access: Pick<AccessControl, "isAllowed">,
    private readonly logger?: Pick<Logger, "debug" | "warn">,
    private readonly identity = generateKeyPairSync("x25519").privateKey) {}

  private issue(userId: number, deviceId?: string, acknowledged = false) {
    const at = Date.now();
    for (const [key, grant] of this.grants) {
      if (at - grant.at >= 600_000 || (grant.userId === userId && grant.deviceId === deviceId)) this.grants.delete(key);
    }
    const code = deviceId ? randomBytes(32).toString("base64url") : randomBytes(16).toString("hex").toUpperCase();
    this.grants.set(sha256Hex(code), { at, userId, deviceId, acknowledged });
    return { code, expiresAt: at + 600_000 };
  }

  pair(userId: number) {
    const grant = this.issue(userId);
    grant.code = "K2." + grant.code + "." + publicPart(this.identity);
    return grant;
  }

  async secureEnroll(input: unknown) {
    const message = z.strictObject({ peer: keyText, payload: z.string().max(32768) }).safeParse(input);
    if (!message.success) throw denied();
    const { peer, payload } = message.data;
    let channel, enrollment;
    try {
      channel = pairingChannel(this.identity, peer);
      enrollment = JSON.parse(channel.decode(payload));
    } catch { throw denied(); }
    const { code, platform, name, defaultFolder } = Enrollment.parse(enrollment);
    const folder = checkFolder(platform, defaultFolder);
    const hash = sha256Hex(code);
    const grant = this.grants.get(hash);
    if (!grant || grant.deviceId || Date.now() >= grant.at + 600_000) throw denied();
    this.grants.delete(hash);
    if (!await this.access.isAllowed(grant.userId)) throw denied();
    const id = randomUUID();
    const stored = "v2:" + peer;
    await this.db.execute(sql`insert into client_devices (id,user_id,token_hash,name,platform,default_folder,created_at)
      values (${id},${grant.userId},${stored},${name},${platform},${folder},${Date.now()})`);
    return { payload: channel.encode("paired") };
  }

  async authenticate(request: Request) {
    if (request.headers.has("origin")) return;
    if (request.headers.get("x-client-protocol") !== "2") return;
    const peer = keyText.safeParse(request.headers.get("x-device-key"));
    const nonce = keyText.safeParse(request.headers.get("x-device-nonce"));
    if (!peer.success || !nonce.success || request.headers.has("authorization")) return;
    const row = await queryOne<Registration>(this.db, sql`select id, user_id, platform from client_devices
      where token_hash = ${"v2:" + peer.data}`);
    if (row && !await this.access.isAllowed(row.user_id)) return;
    // A client revoked while offline still needs authenticated notice. A
    // proxy-generated HTTP failure must never erase its local pairing.
    let channel;
    try { channel = liveChannel(this.identity, peer.data, nonce.data); } catch { return; }
    return new DeviceConnection(row?.id ?? "", row?.user_id ?? 0, { ...channel, platform: row?.platform }, this.logger);
  }

  attach(client: DeviceConnection, socket: Parameters<DeviceConnection["connect"]>[0]) {
    client.authenticate(socket, unlink => {
      if (!unlink) return this.activate(client, socket);
      // Authenticate before removing anything, then use only the identity
      // associated with this channel. Already absent registrations are done.
      const removed = client.id ? this.revoke(client.userId, client.id) : Promise.resolve();
      void removed.then(() => client.confirmDisconnect()).catch(() => client.close(1011, "authorization"));
    });
  }

  private activate(client: DeviceConnection, socket: Parameters<DeviceConnection["connect"]>[0]) {
    if (this.shutdown.signal.aborted) return socket.close(1001);
    if (!client.id) return client.close(4001, "revoked");
    this.clients.get(client.id)?.close(1001, "replaced");
    this.clients.set(client.id, client);
    client.signal.addEventListener("abort", () => {
      if (this.clients.get(client.id) !== client) return;
      this.clients.delete(client.id);
      for (const [key, grant] of this.grants) if (grant.deviceId === client.id) this.grants.delete(key);
    }, { once: true });
    client.connect(socket, () => this.access.isAllowed(client.userId), this.offlineTurns);
    void this.owned(client.userId, client.id).then(() => {
      if (this.clients.get(client.id) === client) this.arrivals.dispatchEvent(new Event(client.id));
    }).catch(error => {
      // Code 4001 makes the desktop forget its credentials. Only a confirmed
      // revocation can do that, never a temporary database outage.
      if (error instanceof DeviceError && error.reason === "revoked") client.close(4001, "revoked");
      else client.close(1011, "authorization");
    });
  }

  status(id: string) {
    return this.clients.get(id)?.status() ?? { online: false, verified: false, autoEnabled: false, fullEnabled: false };
  }

  async list(userId: number): Promise<ClientDevice[]> {
    const devices = await this.db.query<Registration & { icon: ClientDevice["icon"] | null }>(sql`
      select id, name, icon, platform, default_folder from client_devices
      where user_id = ${userId} order by created_at, id`);
    return devices.map(row => ({ id: row.id, name: row.name, platform: row.platform, defaultFolder: row.default_folder,
      ...(row.icon && { icon: row.icon }), ...this.status(row.id) }));
  }

  async rename(userId: number, id: string, input: unknown) {
    const { name, icon } = Rename.parse(input);
    const changeIcon = icon === undefined ? sql`` : sql`, icon = ${icon}`;
    await this.db.transaction(async tx => {
      const renamed = await queryOne(tx, sql`update client_devices set name = ${name}${changeIcon}
        where id = ${id} and user_id = ${userId} returning id`);
      if (!renamed) throw new ConversationError(404, "Computer not found.");

      // Existing chats keep their own workspace snapshot. Change only the display name.
      await tx.execute(tx.dialect === "postgres"
        ? sql`update threads set device_workspace = jsonb_set(device_workspace::jsonb, '{name}', to_jsonb(${name}::text))::text
            where user_id = ${userId} and device_workspace::jsonb ->> 'deviceId' = ${id}`
        : sql`update threads set device_workspace = json_set(device_workspace, '$.name', ${name})
            where user_id = ${userId} and json_extract(device_workspace, '$.deviceId') = ${id}`);
    });
  }

  async revoke(userId: number, id: string) {
    await this.db.transaction(async tx => {
      const removed = await queryOne(tx, sql`delete from client_devices where id = ${id} and user_id = ${userId} returning id`);
      if (!removed) throw new ConversationError(404, "Computer not found.");
      const deviceId = tx.dialect === "postgres" ? sql`device_workspace::jsonb ->> 'deviceId'`
        : sql`json_extract(device_workspace, '$.deviceId')`;
      await tx.execute(sql`update chat_schedules set enabled = 0, updated_at = ${Date.now()}
        where user_id = ${userId} and enabled = 1 and thread_id in
          (select id from threads where user_id = ${userId} and ${deviceId} = ${id})`);
    });
    const client = this.clients.get(id);
    if (client) client.close(4001, "revoked");
    else this.offlineTurns.cancel(id, new DeviceError("revoked"));
    this.arrivals.dispatchEvent(new Event(id));
  }

  private async owned(userId: number, deviceId: string) {
    const device = await queryOne<Registration>(this.db, sql`select id,user_id,name,platform,default_folder from client_devices
      where id = ${deviceId} and user_id = ${userId}`);
    if (!device) throw new DeviceError("revoked", 404);
    return device;
  }

  async update(userId: number, deviceId: string, input: unknown,
    versions: () => Promise<{ client?: string; codex?: string }>, signal?: AbortSignal) {
    const { component, connectionId } = z.strictObject({ component: z.enum(["client", "codex"]), connectionId: z.uuid() }).parse(input);
    await this.owned(userId, deviceId);
    const client = this.connected(userId, deviceId);
    if (!client.verified || connectionId !== client.connectionId || client.busy) throw new DeviceError("busy");
    const latest = await versions();
    const status = client.status();
    if (client !== this.clients.get(deviceId) || client.busy || !(component === "client"
      ? status.clientUpdate && newerVersion(latest.client, status.clientVersion)
      : status.codexUpdate && newerVersion(latest.codex, status.codexVersion))) throw new DeviceError("busy");
    await client.request({ action: component === "client" ? "update-client" : "update-codex" }, signal);
    return { requested: true };
  }

  async warn(userId: number, deviceId: string, acknowledged = false) {
    await this.owned(userId, deviceId);
    const client = this.connected(userId, deviceId);
    await client.request({ action: "refresh" }, AbortSignal.timeout(6000));
    if (this.connection(userId, { deviceId, mode: "full" }) !== client) throw offline();
    const { code, expiresAt } = this.issue(userId, deviceId, acknowledged);
    return { confirmation: code, expiresAt };
  }

  private connected(userId: number, deviceId: string) {
    const client = this.clients.get(deviceId);
    if (!client || client.userId !== userId) throw offline();
    return client;
  }

  connection(userId: number, device: Pick<DeviceWorkspace, "deviceId" | "mode">) {
    const client = this.connected(userId, device.deviceId);
    if (client.updateRequired) throw new DeviceError("outdated");
    if (device.mode === "auto" && !client.autoEnabled) throw new DeviceError("auto");
    if (device.mode === "full" && !client.fullEnabled) {
      throw new DeviceError("full");
    }
    return client;
  }

  readyForSchedule(userId: number, device: DeviceWorkspace) {
    try { return this.connection(userId, device).verified; }
    catch (error) {
      if (error instanceof DeviceError) return false;
      throw error;
    }
  }

  // Only for a turn whose startup lost its previously authorized connection.
  // Other requests (file access, grants, setup) keep failing closed immediately.
  async reconnected(userId: number, device: DeviceWorkspace, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.shutdown.signal.throwIfAborted();
    if (!this.clients.has(device.deviceId)) {
      let arrived!: () => void;
      const connected = new Promise<void>(resolve => { arrived = resolve; });
      this.arrivals.addEventListener(device.deviceId, arrived, { once: true });
      const timeout = AbortSignal.timeout(5_000);
      const active = AbortSignal.any([timeout, this.shutdown.signal, ...(signal ? [signal] : [])]);
      try { await raceWithAbort(connected, active); }
      catch (error) { if (timeout.aborted && active.reason === timeout.reason) throw offline(); throw error; }
      finally { this.arrivals.removeEventListener(device.deviceId, arrived); }
    }
    // Re-evaluate the current client's Auto / Full opt-in on every attempt.
    return this.connection(userId, device);
  }

  async prepare(userId: number, target: DeviceTarget, signal?: AbortSignal): Promise<DeviceWorkspace> {
    const row = await this.owned(userId, target.deviceId);
    const client = this.connection(userId, target);
    if (target.mode === "full") {
      const hash = sha256Hex(target.confirmation ?? "");
      const grant = this.grants.get(hash);
      if (!grant || grant.userId !== userId || grant.deviceId !== row.id || Date.now() >= grant.at + 600_000) throw denied();
      const delay = fullAccessDelaySeconds(row.platform);
      if (!grant.acknowledged && delay && Date.now() < grant.at + delay * 1000)
        throw new ConversationError(409, "Read the Full Access warning for five seconds first.");
      this.grants.delete(hash);
    }
    const folder = target.folder ? checkFolder(row.platform, target.folder) : "";
    const session = randomUUID();
    const reply = await client.request({ action: "prepare", folder, mode: target.mode, session }, signal);
    if (!reply.folder) throw offline();
    const canonical = checkFolder(row.platform, reply.folder);
    if (!folder && nativePath(row.platform).join(row.default_folder, session) !== canonical) throw denied();
    return { deviceId: row.id, name: row.name, platform: row.platform,
      folder: canonical, mode: target.mode, windowsSandbox: client.windowsSandbox };
  }

  close() {
    this.shutdown.abort(offline());
    this.grants.clear();
    this.offlineTurns.close();
    for (const connection of this.clients.values()) connection.close();
  }
}
