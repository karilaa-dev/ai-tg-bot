import { sql } from "drizzle-orm";
import { valueList, type SqlExecutor } from "../db/sql.js";
import type { SandboxCosts } from "../modal/costs.js";
import { MODAL_REQUESTS } from "../modal/resources.js";
import type { WebUsageReport, WebUsageTotals } from "./types.js";
import type { UsageScope } from "./usage.js";

const DAY = 86_400_000;
// https://modal.com/pricing (Sandboxes, USD per physical core-second and GiB-second).
// Only a fallback for active time. Burst limits are not reservations.
const baseUsdPerSecond = MODAL_REQUESTS.cpu * 0.00003942 + MODAL_REQUESTS.memoryMiB / 1024 * 0.00000667;

type Cost = NonNullable<WebUsageTotals["modalCost"]>;
function addCost(bucket: Pick<WebUsageTotals, "modalCost"> | undefined, usd: number, basis: Cost["basis"]) {
  if (!bucket) return;
  const cost = bucket.modalCost ??= { usd: 0, basis };
  cost.usd += usd;
  if (basis === "estimated") cost.basis = basis;
}

interface Activity {
  activeMs: number;
  threads: Map<string, number>;
}

/** Keep the denominators private to this report, including other chats on
 * single-thread requests. Only the selected thread's share leaves the server. */
export class ModalUsage {
  private readonly activity = new Map<number, Map<number, Activity>>();
  private readonly owners = new Map<string, number>();
  private readonly players = new Map<string, { userId: number; days: Map<number, number> }>();
  private firstDay = Infinity;

  constructor(private readonly scope: UsageScope, private readonly costs?: SandboxCosts) {}

  async readVolumes(db: SqlExecutor, botUserId?: number) {
    if (!this.costs || (this.scope.threadId !== undefined && !this.activity.size)) return;
    const { userId, threadId } = this.scope;
    const rows = await db.query<{ volume: string; owner: number; first: number | null }>(sql`
      select v.volume_id as volume, v.user_id as owner, min(t.created_at) as first
      from modal_user_volumes v left join modal_workspaces w
        on w.deployment_id = v.deployment_id and w.user_id = v.user_id
      left join threads t on t.id = w.thread_id and t.user_id = v.user_id
      where v.deployment_id = ${this.costs.deploymentId} and v.app_name = ${this.costs.appName}
        and v.volume_id is not null
        ${botUserId === undefined ? sql`` : sql`and v.user_id <> ${botUserId}`}
        ${userId === undefined ? sql`` : sql`and v.user_id = ${userId}`}
        ${threadId === undefined ? sql`` : sql`and v.user_id = (select user_id from threads where id = ${threadId})`}
      group by v.volume_id, v.user_id
    `);
    for (const row of rows) {
      this.owners.set(row.volume, row.owner);
      if (row.first) this.firstDay = Math.min(this.firstDay, Math.floor(row.first / DAY) * DAY);
    }
  }

  record(day: number, userId: number, threadId: string, activeMs: number) {
    if (!activeMs) return;
    const users = this.activity.get(day) ?? new Map<number, Activity>();
    this.activity.set(day, users);
    const user = users.get(userId) ?? { activeMs: 0, threads: new Map<string, number>() };
    users.set(userId, user);
    user.activeMs += activeMs;
    user.threads.set(threadId, (user.threads.get(threadId) ?? 0) + activeMs);
    this.firstDay = Math.min(this.firstDay, day);
  }

  // Offline workspace commands use the same billing tag. Check turn days
  // for reported charges even when there is no connected time to estimate.
  recordMinecraftDay(userId: number, threadId: string, day: number, connectedMs = 0) {
    const player = this.players.get(threadId) ?? { userId, days: new Map<number, number>() };
    this.players.set(threadId, player);
    player.days.set(day, (player.days.get(day) ?? 0) + connectedMs);
    this.firstDay = Math.min(this.firstDay, day);
  }

  recordMinecraft(userId: number, threadId: string, start: number, end: number) {
    for (let day = Math.floor(start / DAY) * DAY; day < end; day += DAY) {
      this.recordMinecraftDay(userId, threadId, day, Math.min(day + DAY, end) - Math.max(day, start));
    }
  }

  // A single-chat report needs the other chats' VM time only on the days
  // this chat used the sandbox. Limit SQL parameters even for long histories.
  *siblingFilters() {
    const { threadId } = this.scope;
    if (threadId === undefined || !this.owners.size) return;
    const [owner] = this.owners.values();
    const days = [...this.activity.keys()].map(day => day / DAY);
    for (let i = 0; i < days.length; i += 500) {
      yield sql`"userId" = ${owner} and id <> ${threadId} and usage is not null
        and "startedAt" / 86400000 in (${valueList(days.slice(i, i + 500))})`;
    }
  }

  addSiblingTime(timestamp: number, userId: number, activeMs: number) {
    const activity = this.activity.get(Math.floor(timestamp / DAY) * DAY)?.get(userId);
    if (activity) activity.activeMs += activeMs;
  }

  get earliestDay() { return this.scope.threadId === undefined ? this.firstDay : Infinity; }

  async apply(report: WebUsageReport, signal?: AbortSignal) {
    const single = this.scope.threadId !== undefined;
    const today = Math.floor(report.until / DAY) * DAY;
    const days: number[] = [];
    if (!single && this.owners.size) {
      // Include charges on quiet days, such as downloads and idle time.
      const start = report.since ?? Math.min(this.firstDay, today);
      for (let day = start; day <= today; day += DAY) days.push(day);
    } else {
      const activeDays = new Set(this.activity.keys());
      for (const player of this.players.values()) {
        for (const day of player.days.keys()) activeDays.add(day);
      }
      days.push(...activeDays);
    }
    if (!days.length) return;

    const prices = this.owners.size || this.players.size ? await this.costs?.load(days, signal) : undefined;
    signal?.throwIfAborted();
    if (prices && prices.size < days.length) report.modalCostsIncomplete = true;
    const daily = new Map(report.daily.map(bucket => [Date.parse(bucket.date), bucket]));
    const threads = new Map(report.threads.map(thread => [thread.id, thread]));
    const people = new Map(report.users?.map(user => [user.id, user]));
    if (report.modalCostsIncomplete) {
      for (const day of days) {
        const bucket = daily.get(day);
        if (bucket && !prices?.has(day)) bucket.modalCostsIncomplete = true;
      }
      for (const owner of this.owners.values()) {
        const person = people.get(owner);
        if (person) person.modalCostsIncomplete = true;
      }
    }
    for (const [id, player] of this.players) {
      const person = people.get(player.userId);
      for (const [day, ms] of player.days) {
        const charge = prices?.get(day)?.get("mc-" + id);
        if (prices && !prices.has(day)) {
          const game = threads.get(id)?.minecraft;
          if (game) game.modalCostsIncomplete = true;
          if (person) person.modalCostsIncomplete = true;
          if (person?.minecraft) person.minecraft.modalCostsIncomplete = true;
        }
        if (charge === undefined && !ms) continue;
        const usd = charge ?? ms / 1000 * baseUsdPerSecond;
        const basis = charge === undefined ? "estimated" : "reported";
        addCost(report.totals, usd, basis);
        addCost(daily.get(day), usd, basis);
        addCost(threads.get(id), usd, basis);
        addCost(person, usd, basis);
        addCost(person?.minecraft, usd, basis);
      }
    }
    for (const day of days) {
      const users = this.activity.get(day);
      const charges = new Map<number, number>();
      for (const [volume, usd] of prices?.get(day) ?? []) {
        const owner = this.owners.get(volume);
        if (owner === undefined) continue;
        charges.set(owner, usd);
        if (!single) {
          addCost(report.totals, usd, "reported");
          addCost(people.get(owner), usd, "reported");
          addCost(daily.get(day), usd, "reported");
          if (!users?.has(owner) && usd > 0) report.unassignedModalCostUsd = (report.unassignedModalCostUsd ?? 0) + usd;
        }
      }
      for (const [owner, activity] of users ?? []) {
        const charge = charges.get(owner);
        const basis = charge === undefined ? "estimated" : "allocated";
        for (const [id, ms] of activity.threads) {
          const usd = charge === undefined ? ms / 1000 * baseUsdPerSecond : charge * (ms / activity.activeMs);
          addCost(threads.get(id), usd, basis);
          if (single || charge === undefined) {
            addCost(report.totals, usd, basis);
            addCost(people.get(owner), usd, basis);
            addCost(daily.get(day), usd, basis);
          }
        }
      }
    }
  }
}
