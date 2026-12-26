import type { App } from "modal";
import type { AppConfig } from "../config.js";
import { raceWithAbort } from "../files/cancel.js";
import type { Logger } from "../logger.js";

const DAY = 86_400_000;
type VolumeCosts = ReadonlyMap<string, number>;

export interface SandboxCosts {
  appName: string;
  deploymentId: string;
  load(days: number[], signal?: AbortSignal): Promise<Map<number, VolumeCosts>>;
}

// The existing volume tag identifies a user's shared VM across restarts. Query
// one UTC day at a time so changing the report period never changes a chat's
// share of a completed day. No chat IDs or Telegram IDs go to Modal.
export class ModalCosts implements SandboxCosts {
  readonly appName: string;
  readonly deploymentId: string;
  private readonly cache = new Map<number, { costs?: VolumeCosts; refreshAt: number }>();
  private readonly pending = new Map<number, Promise<void>>();
  private lookupRetryAt = 0;
  private app?: Promise<Pick<App, "sandboxes">>;

  constructor(
    config: Pick<AppConfig, "MODAL_APP_NAME" | "SANDBOX_DEPLOYMENT_ID">,
    private readonly lookup: () => Promise<Pick<App, "sandboxes">>,
    private readonly logger?: Logger,
  ) {
    this.appName = config.MODAL_APP_NAME;
    this.deploymentId = config.SANDBOX_DEPLOYMENT_ID;
  }

  async load(days: number[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const now = Date.now();
    const missing = days.filter(day => (this.cache.get(day)?.refreshAt ?? 0) <= now).sort((a, b) => b - a);
    if (missing.length && now >= this.lookupRetryAt) {
      // Bound the latency of a cold all-time report. The dashboard's next
      // poll picks up completed reads and continues back through history.
      const timeout = AbortSignal.timeout(2_000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let index = 0;
      const worker = async () => {
        while (!stop.aborted && index < missing.length && Date.now() >= this.lookupRetryAt) {
          const day = missing[index++]!;
          if ((this.cache.get(day)?.refreshAt ?? 0) > Date.now()) continue;
          let task = this.pending.get(day);
          if (!task) {
            task = this.fetchDay(day).finally(() => this.pending.delete(day));
            this.pending.set(day, task);
          }
          await task;
        }
      };
      await raceWithAbort(Promise.all([worker(), worker(), worker()]), stop).catch(error => {
        if (!timeout.aborted) throw error;
      });
      signal?.throwIfAborted();
    }
    const result = new Map<number, VolumeCosts>();
    for (const day of days) {
      const entry = this.cache.get(day);
      if (entry?.costs) result.set(day, entry.costs);
    }
    return result;
  }

  private async fetchDay(day: number) {
    let app: Pick<App, "sandboxes">;
    try {
      app = await (this.app ??= this.lookup());
    } catch {
      this.app = undefined;
      if (Date.now() >= this.lookupRetryAt) this.logger?.warn("Modal app lookup failed. Retrying in five minutes.");
      this.lookupRetryAt = Date.now() + 300_000;
      return;
    }
    try {
      const costs = new Map<string, number>();
      const until = day + DAY <= Date.now() ? new Date(day + DAY) : undefined;
      // https://modal.com/docs/guide/sandbox-resources#cost-attribution
      for await (const group of app.sandboxes.stats({ since: new Date(day), until, groupByTags: ["volume"] })) {
        const volume = group.tags.volume;
        if (!volume) continue;
        const usd = Number(group.cost);
        if (!group.cost.trim() || !Number.isFinite(usd) || usd < 0) throw new Error("Invalid Modal cost");
        costs.set(volume, usd);
      }
      // Allow for metering lag, especially around midnight.
      const now = Date.now();
      const ttl = !until ? 60_000 : day + 2 * DAY > now ? 15 * 60_000 : DAY;
      this.cache.set(day, { costs, refreshAt: now + ttl });
    } catch {
      // Keep the last complete result for this day and continue other dates.
      this.cache.set(day, { costs: this.cache.get(day)?.costs, refreshAt: Date.now() + 300_000 });
      this.logger?.warn("Modal sandbox costs unavailable for one day. Retrying in five minutes.", { day });
    }
  }
}
