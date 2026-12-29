import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { AccessControl } from "../access/control.js";
import { ConversationError } from "../application/errors.js";
import { queryOne, type SqlExecutor } from "../db/sql.js";
import { sha256Hex } from "../files/hash.js";
import type { ClientDevice, DeviceTarget, DeviceWorkspace } from "../web/device-types.js";
import { DeviceConnection } from "./connection.js";
import { checkFolder, DeviceName, nativePath, Platform } from "./workspace.js";

type Registration = { id: string; user_id: number; name: string; platform: ClientDevice["platform"]; default_folder: string };
type Grant = { userId: number; at: number; deviceId?: string };
const Enrollment = z.strictObject({
  code: z.string().max(64), name: DeviceName, platform: Platform, defaultFolder: z.string().min(1).max(2048),
});
const denied = () => new ConversationError(403, "Pairing or permission expired. Start again from the website.");
const offline = () => new ConversationError(409, "Computer offline. Open AI KaRiLaA on that computer and try again.");

export class DeviceHub {
  private readonly clients = new Map<string, DeviceConnection>();
  private readonly grants = new Map<string, Grant>();

  constructor(private readonly db: SqlExecutor, private readonly access: Pick<AccessControl, "isAllowed">) {}

  private issue(userId: number, deviceId?: string) {
    const at = Date.now();
    for (const [key, grant] of this.grants) {
      if (at - grant.at >= 600_000 || (grant.userId === userId && grant.deviceId === deviceId)) this.grants.delete(key);
    }
    const code = deviceId ? randomBytes(32).toString("base64url") : randomBytes(10).toString("hex").toUpperCase();
    this.grants.set(sha256Hex(code), { at, userId, deviceId });
    return { code, expiresAt: at + 600_000 };
  }

  pair(userId: number) { return this.issue(userId); }

  async enroll(input: unknown) {
    const { code, platform, name, defaultFolder } = Enrollment.parse(input);
    const folder = checkFolder(platform, defaultFolder);
    const hash = sha256Hex(code.trim().replace(/[ -]/g, "").toUpperCase());
    const grant = this.grants.get(hash);
    if (!grant || grant.deviceId || Date.now() >= grant.at + 600_000) throw denied();
    this.grants.delete(hash);
    if (!await this.access.isAllowed(grant.userId)) throw denied();
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    await this.db.execute(sql`insert into client_devices (id,user_id,token_hash,name,platform,default_folder,created_at)
      values (${id},${grant.userId},${sha256Hex(token)},${name},${platform},${folder},${Date.now()})`);
    return { id, token };
  }

  async authenticate(request: Request) {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "");
    if (!match || request.headers.has("origin") || request.headers.get("x-client-protocol") !== "1") return;
    const row = await queryOne<Registration>(this.db, sql`select id, user_id, platform from client_devices where token_hash = ${sha256Hex(match[1])}`);
    if (!row || !await this.access.isAllowed(row.user_id)) return;
    const win = request.headers.get("x-windows-sandbox");
    const windowsSandbox = row.platform === "windows" && (win === "mxc" || win === "elevated") ? win : undefined;
    return new DeviceConnection(row.id, row.user_id,
      request.headers.get("x-device-auto") === "1" && (row.platform !== "windows" || !!windowsSandbox), windowsSandbox);
  }

  attach(client: DeviceConnection, socket: Parameters<DeviceConnection["connect"]>[0]) {
    this.clients.get(client.id)?.close();
    this.clients.set(client.id, client);
    client.signal.addEventListener("abort", () => {
      if (this.clients.get(client.id) === client) this.clients.delete(client.id);
    }, { once: true });
    client.connect(socket, () => this.access.isAllowed(client.userId));
    void this.owned(client.userId, client.id).catch(() => client.close(4001));
  }

  async list(userId: number): Promise<ClientDevice[]> {
    const devices = await this.db.query<Registration>(sql`select id, name, platform, default_folder from client_devices
      where user_id = ${userId} order by created_at, id`);
    return devices.map(row => {
      const live = this.clients.get(row.id);
      return { id: row.id, name: row.name, platform: row.platform, defaultFolder: row.default_folder,
        online: !!live, autoEnabled: live?.autoEnabled ?? false };
    });
  }

  async revoke(userId: number, id: string) {
    const removed = await queryOne(this.db, sql`delete from client_devices where id = ${id} and user_id = ${userId} returning id`);
    if (!removed) throw new ConversationError(404, "Computer not found.");
    this.clients.get(id)?.close(4001);
  }

  private async owned(userId: number, deviceId: string) {
    const device = await queryOne<Registration>(this.db, sql`select id,user_id,name,platform,default_folder from client_devices
      where id = ${deviceId} and user_id = ${userId}`);
    if (!device) throw new ConversationError(404, "Computer is no longer paired.");
    return device;
  }

  async warn(userId: number, deviceId: string) {
    await this.owned(userId, deviceId);
    const { code, expiresAt } = this.issue(userId, deviceId);
    return { confirmation: code, expiresAt };
  }

  connection(userId: number, device: Pick<DeviceWorkspace, "deviceId" | "mode">) {
    const client = this.clients.get(device.deviceId);
    if (!client || client.userId !== userId) throw offline();
    if (device.mode === "auto" && !client.autoEnabled) throw new ConversationError(409, "Auto is disabled on this computer.");
    return client;
  }

  async prepare(userId: number, target: DeviceTarget, signal?: AbortSignal): Promise<DeviceWorkspace> {
    const row = await this.owned(userId, target.deviceId);
    const client = this.connection(userId, target);
    if (target.mode === "full") {
      const hash = sha256Hex(target.confirmation ?? "");
      const grant = this.grants.get(hash);
      if (!grant || grant.userId !== userId || grant.deviceId !== row.id || Date.now() >= grant.at + 600_000) throw denied();
      if (Date.now() < grant.at + 5000) throw new ConversationError(409, "Read the Full Access warning for five seconds first.");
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
    this.grants.clear();
    for (const connection of this.clients.values()) connection.close();
  }
}
