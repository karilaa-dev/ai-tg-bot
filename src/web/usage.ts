import { sql, type SQL } from "drizzle-orm";
import { valueList, type SqlExecutor } from "../db/sql.js";
import type { UserRow } from "../db/types.js";
import { CODEX_CACHE_MS } from "../codex/cache-policy.js";
import type { InferenceUsageCall } from "../codex/usage.js";
import type { MinecraftStore } from "../minecraft/store.js";
import type { SandboxCosts } from "../modal/costs.js";
import { ModalUsage } from "./usage-modal.js";
import { estimateCodexCache } from "./usage-cache.js";
import { estimateCallCost, usagePricing, type PricingCatalog, type UsagePricing } from "./usage-pricing.js";
import { usageEstimate, type WebMessageUsage, type WebModelUsage, type WebUsageReport, type WebUsageTotals, type WebUserUsage } from "./types.js";

export type MinecraftUsageSource = Pick<MinecraftStore, "usage" | "usageOwners">;
type UsagePerson = Pick<UserRow, "tg_id" | "first_name" | "username" | "lang" | "memory_enabled" | "stream_mode">;
export interface UsageScope { userId?: number; threadId?: string; days?: number; minecraftOnly?: boolean }
interface UsageRow {
  rowId: number; id: string; userId: number; title: string; archived: number;
  messageId: number | null; provider: string | null; model: string | null; usage: string | null; timestamp: number;
  startedAt?: number; previousUsage?: string | null; nextUsage?: string | null;
}
type UsageInput = Pick<UsageRow, "usage" | "provider" | "model" | "startedAt" | "previousUsage" | "nextUsage"> & { timestamp?: number };
const tokenKeys = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
const counterKeys = ["estimatedCacheReadTokens", "estimatedCacheWriteTokens",
  "fastModeCalls", "standardModeCalls", "unknownFastModeCalls", "cacheReadReportedCalls",
  "cacheWriteReportedCalls", "cacheReadUnreportedCalls", "cacheWriteUnreportedCalls", "aggregateUsageEntries"] as const;
const validCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function record(value: unknown): Record<string, unknown> | undefined { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }

function parseCall(raw: unknown): InferenceUsageCall | null {
  const call = record(raw);
  if (!call || typeof call.provider !== "string" || typeof call.model !== "string"
    || !tokenKeys.every(key => validCount(call[key]))) return null;
  const parsed: InferenceUsageCall = {
    provider: call.provider, model: call.model, inputTokens: Number(call.inputTokens), outputTokens: Number(call.outputTokens),
    cacheReadTokens: Number(call.cacheReadTokens), cacheWriteTokens: Number(call.cacheWriteTokens),
  };
  // Optional metadata must not hide otherwise valid token counts. Copy only the
  // public usage fields, never arbitrary data stored alongside a call.
  for (const key of ["fastMode", "cacheReadReported", "cacheWriteReported", "costReported", "aggregate"] as const) {
    if (typeof call[key] === "boolean") parsed[key] = call[key];
  }
  for (const key of ["serviceTier", "requestedServiceTier"] as const) {
    if (typeof call[key] === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(call[key])) parsed[key] = call[key];
  }
  if (typeof call.source === "string" && call.source.length <= 120 && !/[\x00-\x1f]/.test(call.source)) parsed.source = call.source;
  if (validCount(call.reasoningTokens) && call.reasoningTokens <= parsed.outputTokens) parsed.reasoningTokens = call.reasoningTokens;
  if (validCount(call.cacheWrite1hTokens) && call.cacheWrite1hTokens <= parsed.cacheWriteTokens) parsed.cacheWrite1hTokens = call.cacheWrite1hTokens;
  if (call.provider === "openai-codex" && validCount(call.cacheWrite12hTokens)
    && call.cacheWrite12hTokens <= parsed.cacheWriteTokens) parsed.cacheWrite12hTokens = call.cacheWrite12hTokens;
  const cache = record(call.codexCache);
  if (call.provider === "openai-codex" && cache && validCount(cache.eligible) && validCount(cache.matched)
    && cache.matched <= cache.eligible && cache.eligible <= parsed.inputTokens + parsed.cacheReadTokens + parsed.cacheWriteTokens) {
    parsed.codexCache = { eligible: cache.eligible, matched: cache.matched };
  }
  const cost = record(call.cost);
  if (cost && ["input", "output", "cacheRead", "cacheWrite", "total"].every(key => typeof cost[key] === "number" && Number.isFinite(cost[key]) && Number(cost[key]) >= 0)) {
    parsed.cost = { input: Number(cost.input), output: Number(cost.output), cacheRead: Number(cost.cacheRead), cacheWrite: Number(cost.cacheWrite), total: Number(cost.total) };
  }
  return parsed;
}

function readUsage(usage: string | null) {
  let value: Record<string, unknown> | undefined;
  try { value = record(JSON.parse(usage ?? "null")); } catch { return null; }
  // Idle compaction is a system action with its own usage, outside any chat turn.
  if (value?.action) value = record(value.usage);
  if (!value || !tokenKeys.every(key => validCount(value[key]))) return null;
  const rawVm = record(value.vm);
  const vm = rawVm && validCount(rawVm.starts) && validCount(rawVm.operations) && validCount(rawVm.activeMs)
    && rawVm.starts <= rawVm.operations && (rawVm.operations > 0 || rawVm.activeMs === 0)
    ? { starts: rawVm.starts, operations: rawVm.operations, activeMs: rawVm.activeMs } : undefined;
  return { value, vm };
}

function parseUsage(row: Pick<UsageRow, "usage" | "provider" | "model">) {
  const usage = readUsage(row.usage);
  if (!usage) return null;
  const { value, vm } = usage;
  const totals = value as unknown as InferenceUsageCall;
  const rawCalls = value.calls;
  if (Array.isArray(rawCalls)) {
    const calls = rawCalls.map(parseCall);
    if (calls.every((call): call is InferenceUsageCall => call !== null)
      && tokenKeys.every(key => calls.reduce((sum, call) => sum + call[key], 0) === totals[key])) return { calls, perCall: true, vm };
  }
  return { calls: [{
    provider: row.provider ?? "unknown", model: row.model ?? "Unknown model",
    inputTokens: totals.inputTokens, outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens, cacheWriteTokens: totals.cacheWriteTokens,
    aggregate: true,
  }], perCall: false, vm };
}

export function emptyUsage(): WebUsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
    estimatedCacheReadTokens: 0, estimatedCacheWriteTokens: 0,
    reasoningTokens: null, cacheReadRatio: null, recordedTurns: 0, missingUsageTurns: 0, unpricedTurns: 0, estimatedCostUsd: null,
    fastModeCalls: 0, standardModeCalls: 0, unknownFastModeCalls: 0, cacheReadReportedCalls: 0, cacheWriteReportedCalls: 0,
    cacheReadUnreportedCalls: 0, cacheWriteUnreportedCalls: 0, aggregateUsageEntries: 0 };
}

function addUsage(target: WebUsageTotals, source: WebUsageTotals) {
  if (source.vm) {
    target.vm ??= { starts: 0, operations: 0, activeMs: 0 };
    target.vm.starts += source.vm.starts;
    target.vm.operations += source.vm.operations;
    target.vm.activeMs += source.vm.activeMs;
  }
  for (const key of [...tokenKeys, ...counterKeys, "recordedTurns", "missingUsageTurns", "unpricedTurns"] as const) target[key] += source[key];
  if (source.reasoningTokens !== null) target.reasoningTokens = (target.reasoningTokens ?? 0) + source.reasoningTokens;
  if (source.estimatedCostUsd !== null) target.estimatedCostUsd = (target.estimatedCostUsd ?? 0) + source.estimatedCostUsd;
  target.totalTokens = tokenKeys.reduce((sum, key) => sum + target[key], 0);
  const prompt = target.inputTokens + target.cacheReadTokens + target.cacheWriteTokens;
  target.cacheReadRatio = prompt ? target.cacheReadTokens / prompt : null;
}

export function summarizeUsage(row: UsageInput, catalog: PricingCatalog): WebMessageUsage {
  const parsed = parseUsage(row);
  const totals: WebMessageUsage = { ...emptyUsage(), models: [], modelCalls: parsed?.perCall && !parsed.calls.some(call => call.aggregate) ? parsed.calls.length : null };
  if (!parsed) { totals.missingUsageTurns = 1; return totals; }
  if (parsed.vm) totals.vm = parsed.vm;
  if (parsed.perCall) totals.calls = [];
  if (!parsed.calls.length) totals.estimatedCostUsd = 0;
  const models = new Map<string, WebModelUsage>();
  const duration = (row.timestamp ?? 0) - (row.startedAt ?? row.timestamp ?? 0);
  const neighbor = (usage: string | null | undefined, index: number) =>
    usage ? parseUsage({ usage, provider: null, model: null })?.calls.at(index) : undefined;
  for (const [i, call] of parsed.calls.entries()) {
    const nearby = !call.codexCache && call.provider === "openai-codex" && !call.aggregate
      && duration >= 0 && duration < CODEX_CACHE_MS;
    const before = nearby ? parsed.calls[i - 1] ?? neighbor(row.previousUsage, -1) : undefined;
    const after = nearby ? parsed.calls[i + 1] ?? neighbor(row.nextUsage, 0) : undefined;
    const estimate = estimateCodexCache(call, before, after);
    const priced = estimate ? {
      ...call,
      inputTokens: call.inputTokens - estimate.estimatedCacheReadTokens - estimate.estimatedCacheWriteTokens,
      cacheReadTokens: call.cacheReadTokens + estimate.estimatedCacheReadTokens,
      cacheWriteTokens: call.cacheWriteTokens + estimate.estimatedCacheWriteTokens,
    } : call;
    totals.calls?.push(estimate ? { ...call, ...estimate } : call);
    const cost = estimateCallCost(priced, catalog, parsed.perCall && !call.aggregate);
    const sample: WebUsageTotals = { ...emptyUsage(), ...Object.fromEntries(tokenKeys.map(key => [key, priced[key]])), ...estimate,
      reasoningTokens: call.reasoningTokens ?? null, estimatedCostUsd: cost,
      fastModeCalls: call.fastMode === true ? 1 : 0, standardModeCalls: call.fastMode === false ? 1 : 0,
      unknownFastModeCalls: call.fastMode === undefined ? 1 : 0, aggregateUsageEntries: call.aggregate ? 1 : 0,
      cacheReadReportedCalls: call.cacheReadReported === true || call.cacheReadTokens > 0 ? 1 : 0,
      cacheWriteReportedCalls: call.cacheWriteReported === true || call.cacheWriteTokens > 0 ? 1 : 0,
      cacheReadUnreportedCalls: call.cacheReadReported !== true && call.cacheReadTokens === 0 ? 1 : 0,
      cacheWriteUnreportedCalls: call.cacheWriteReported !== true && call.cacheWriteTokens === 0 ? 1 : 0 };
    addUsage(totals, sample);
    if (cost === null) totals.unpricedTurns = 1;
    const fastMode = call.fastMode ?? (call.requestedServiceTier ?? call.serviceTier) === "priority";
    const model = modelBucket(models, { provider: call.provider, model: call.model, fastMode });
    addUsage(model, sample);
    model.recordedTurns = 1;
    if (cost === null) model.unpricedTurns = 1;
  }
  totals.recordedTurns = 1;
  totals.models = [...models.values()];
  return totals;
}

// Use the same adjacent records for a single reply, a page and a period
// boundary. Older calls only have turn timestamps, so require both whole
// turns to fit inside the cache window. Never count the neighbors themselves.
function usageContext(now: number, vmOnly = false) {
  const start = sql`coalesce(r.started_at, r.accepted_at)`;
  const end = sql`coalesce(r.finished_at, r.started_at, r.accepted_at)`;
  if (vmOnly) return sql`${start} as "startedAt", ${end} as timestamp`;
  const adjacent = sql`p.thread_id = r.thread_id and p.user_id = r.user_id
    and p.status <> 'queued' and p.steer_into_id is null`;
  return sql`${start} as "startedAt", ${end} as timestamp,
    (select case when p.finished_at <= ${start} and ${end} - coalesce(p.started_at, p.accepted_at) < ${CODEX_CACHE_MS}
      then p.usage_json end from turn_runs p where ${adjacent} and p.id < r.id order by p.id desc limit 1) as "previousUsage",
    (select case when p.started_at >= ${end} and p.finished_at <= ${now} and p.finished_at - ${start} < ${CODEX_CACHE_MS}
      then p.usage_json end from turn_runs p where ${adjacent} and p.id > r.id order by p.id asc limit 1) as "nextUsage"`;
}

async function* usagePages(db: SqlExecutor, now: number, filter: SQL, signal?: AbortSignal, vmOnly = false) {
  // Page each source by primary key and use the same eligibility rules for VM allocation.
  for (const source of ["turns", "messages"] as const) {
    let cursor = 0;
    while (true) {
      signal?.throwIfAborted();
      const selection = source === "turns" ? sql`
        select r.id as "rowId", t.id, t.user_id as "userId", t.title, t.archived,
          r.result_message_id as "messageId", r.provider, r.model, r.usage_json as usage,
          ${usageContext(now, vmOnly)}
        from turn_runs r join threads t on r.thread_id = t.id and r.user_id = t.user_id
        where r.id > ${cursor} and r.status <> 'queued' and r.steer_into_id is null
      ` : sql`
        select m.id as "rowId", t.id, t.user_id as "userId", t.title, t.archived,
          m.id as "messageId", null as provider, null as model,
          case when m.kind = 'idle_compaction' then m.content_json end as usage,
          m.created_at as "startedAt", m.created_at as timestamp
        from messages m join threads t on m.thread_id = t.id
        where m.id > ${cursor} and (m.role = 'assistant' or (m.role = 'system' and m.kind = 'idle_compaction'))
          and not exists (select 1 from turn_runs r where r.result_message_id = m.id)
      `;
      const rows = await db.query<UsageRow>(sql`
        select * from (${selection}) usage_rows
        where ${filter}
          and timestamp <= ${now}
        order by "rowId" asc limit 500
      `);
      signal?.throwIfAborted();
      yield rows;
      // Yield to socket events between pages. SQLite queries can otherwise
      // remain in the microtask queue and delay observing a disconnected client.
      if (signal) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        signal.throwIfAborted();
      }
      if (rows.length < 500) break;
      cursor = rows.at(-1)!.rowId;
    }
  }
}

export class UsageRepository {
  constructor(private readonly db: SqlExecutor, private readonly botUserId?: number,
    private readonly pricing: UsagePricing = usagePricing, private readonly sandboxCosts?: SandboxCosts,
    private readonly minecraft?: MinecraftUsageSource) {}

  async messages(messageIds: number[]): Promise<Map<number, WebMessageUsage>> {
    const result = new Map<number, WebMessageUsage>();
    if (!messageIds.length) return result;
    const rows = await this.db.query<UsageRow>(sql`
      select r.result_message_id as "messageId", r.provider, r.model, r.usage_json as usage, ${usageContext(Date.now())}
      from turn_runs r join messages m on m.id = r.result_message_id and m.thread_id = r.thread_id
      join threads t on t.id = r.thread_id and t.user_id = r.user_id
      where r.result_message_id in (${valueList(messageIds)})
        and ${this.botUserId === undefined ? sql`true` : sql`t.user_id <> ${this.botUserId}`}
    `);
    const catalog = rows.some(row => parseUsage(row)) ? (await this.pricing.load()).catalog : {};
    for (const row of rows) {
      if (row.messageId === null) continue;
      const sample = summarizeUsage(row, catalog);
      const previous = result.get(row.messageId);
      if (previous) {
        addUsage(previous, sample);
        previous.models = mergeModels([...previous.models, ...sample.models]);
        previous.modelCalls = previous.modelCalls === null || sample.modelCalls === null ? null : previous.modelCalls + sample.modelCalls;
        previous.calls = previous.calls && sample.calls ? [...previous.calls, ...sample.calls] : undefined;
      } else result.set(row.messageId, sample);
    }
    return result;
  }

  async report(scope: UsageScope, now = Date.now(), signal?: AbortSignal): Promise<WebUsageReport> {
    // Keep both external calls outside the snapshot, especially because SQLite
    // serializes transactions with other work on its shared connection.
    signal?.throwIfAborted();
    const pricing = await this.pricing.load();
    signal?.throwIfAborted();
    const modal = new ModalUsage(scope, this.sandboxCosts);
    const report = await this.reportSnapshot(scope, now, pricing, modal, signal);
    await modal.apply(report, signal);
    // Only now are charges for idle days and active-time estimates included.
    const cost = (user: WebUserUsage) => usageEstimate(user).usd ?? -1;
    report.users?.sort((a, b) => cost(b) - cost(a) || b.totalTokens - a.totalTokens || a.id - b.id);
    return report;
  }

  private async reportSnapshot(scope: UsageScope, now: number,
    pricing: Awaited<ReturnType<UsagePricing["load"]>>, modal: ModalUsage, signal?: AbortSignal): Promise<WebUsageReport> {
    const today = Math.floor(now / 86_400_000) * 86_400_000;
    const since = scope.days ? today - (scope.days - 1) * 86_400_000 : null;
    const totals = emptyUsage();
    const days = new Map<string, WebUsageReport["daily"][number]>();
    const threads = new Map<string, WebUsageReport["threads"][number]>();
    const models = new Map<string, WebModelUsage>();
    const byUser = scope.userId === undefined && scope.threadId === undefined
      ? new Map<number, Map<string, WebModelUsage>>() : undefined;
    let firstDay = today, lastDay = scope.threadId !== undefined && since === null ? -Infinity : today;
    function addDay(day: number, usage: WebUsageTotals) {
      firstDay = Math.min(firstDay, day);
      // All-time totals remain complete. Keep at most a year for the graph.
      const earliest = Math.max(lastDay, day) - 364 * 86_400_000;
      if (day < earliest) return;
      if (day > lastDay) {
        lastDay = day;
        const cutoff = new Date(earliest).toISOString().slice(0, 10);
        for (const date of days.keys()) if (date < cutoff) days.delete(date);
      }
      const date = new Date(day).toISOString().slice(0, 10);
      const bucket = days.get(date) ?? { ...emptyUsage(), date };
      addUsage(bucket, usage);
      days.set(date, bucket);
    }
    function recordModels(userId: number, items: WebModelUsage[]) {
      let userModels = byUser?.get(userId);
      if (byUser && !userModels) {
        userModels = new Map();
        byUser.set(userId, userModels);
      }
      for (const model of items) {
        mergeModel(models, model);
        if (userModels) mergeModel(userModels, model);
      }
    }
    const people = scope.minecraftOnly ? [] : await this.db.transaction(async db => {
      signal?.throwIfAborted();
      if (db.dialect === "postgres") await db.execute(sql`set transaction isolation level repeatable read read only`);
      const filter = sql`${this.botUserId === undefined ? sql`true` : sql`"userId" <> ${this.botUserId}`}
        ${scope.userId === undefined ? sql`` : sql`and "userId" = ${scope.userId}`}
        ${scope.threadId === undefined ? sql`` : sql`and id = ${scope.threadId}`}
        ${since === null ? sql`` : sql`and timestamp >= ${since}`}`;
      for await (const rows of usagePages(db, now, filter, signal)) {
        for (const row of rows) {
          const summary = summarizeUsage(row, pricing.catalog);
          const day = Math.floor(row.timestamp / 86_400_000) * 86_400_000;
          // Delivery can finish a day later. Use the inference start as the
          // single timestamp for the turn's aggregate VM counters.
          const vmDay = Math.floor((row.startedAt ?? row.timestamp) / 86_400_000) * 86_400_000;
          if (since !== null && vmDay < since) delete summary.vm;
          if (summary.vm) modal.record(vmDay, row.userId, row.id, summary.vm.activeMs);
          addUsage(totals, summary);
          if (summary.vm && vmDay !== day) {
            addDay(vmDay, { ...emptyUsage(), vm: summary.vm });
            addDay(day, { ...summary, vm: undefined });
          } else {
            addDay(day, summary);
          }
          const thread = threads.get(row.id) ?? { ...emptyUsage(), id: row.id, userId: row.userId, title: row.title, archived: Boolean(row.archived) };
          addUsage(thread, summary);
          threads.set(row.id, thread);
          recordModels(row.userId, summary.models);
        }
      }
      await modal.readVolumes(db, this.botUserId);
      firstDay = Math.min(firstDay, modal.earliestDay);
      for (const siblings of modal.siblingFilters()) {
        for await (const rows of usagePages(db, now, siblings, signal, true)) {
          for (const row of rows) {
            const vm = readUsage(row.usage)?.vm;
            if (vm) modal.addSiblingTime(row.startedAt ?? row.timestamp, row.userId, vm.activeMs);
          }
        }
      }
      return byUser ? db.query<UsagePerson>(sql`
        select tg_id, first_name, username, lang, memory_enabled, stream_mode from users
        where ${this.botUserId === undefined ? sql`true` : sql`tg_id <> ${this.botUserId}`}
      `) : [];
    });
    // Read only existing player databases after releasing the chat snapshot.
    // A regular single-thread report never includes the owner's other work.
    if (this.minecraft && scope.threadId === undefined) {
      const owners = this.minecraft.usageOwners();
      for (const userId of scope.userId === undefined ? people.map(person => person.tg_id) : [scope.userId]) {
        if (userId === this.botUserId || !owners.has(userId)) continue;
        signal?.throwIfAborted();
        const game = await this.minecraft.usage(userId, since ?? 0, now);
        if (!game || (!game.sessions.length && !game.turns.length)) continue;
        const usage = emptyUsage();
        for (const turn of game.turns) {
          const summary = summarizeUsage({ usage: turn.usage, provider: null, model: null }, pricing.catalog);
          addUsage(usage, summary);
          const day = Math.floor(turn.at / 86_400_000) * 86_400_000;
          addDay(day, summary);
          modal.recordMinecraftDay(userId, game.id, day);
          recordModels(userId, summary.models);
        }
        if (!game.turns.length) usage.estimatedCostUsd = 0;
        addUsage(totals, usage);
        let activeMs = 0;
        for (const { started, ended } of game.sessions) {
          const start = Math.max(since ?? 0, started);
          if (ended <= start) continue;
          activeMs += ended - start;
          modal.recordMinecraft(userId, game.id, start, ended);
        }
        threads.set(game.id, { ...usage, id: game.id, userId, title: "Minecraft", archived: false,
          minecraft: { sessions: game.sessions.length, activeMs } });
      }
      firstDay = Math.min(firstDay, modal.earliestDay);
    }
    const end = Number.isFinite(lastDay) ? lastDay : today;
    const start = Math.max(since ?? firstDay, end - 364 * 86_400_000);
    // Include quiet days so the graph's spacing represents elapsed time.
    for (let day = start; day <= end; day += 86_400_000) {
      const date = new Date(day).toISOString().slice(0, 10);
      if (!days.has(date)) days.set(date, { ...emptyUsage(), date });
    }
    // A quiet period is zero; a period with untracked/unpriced work is unknown.
    for (const bucket of [totals, ...days.values()]) {
      if (!bucket.recordedTurns && !bucket.missingUsageTurns) bucket.estimatedCostUsd = 0;
    }
    return { totals, daily: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)), dailyTruncated: start > (since ?? firstDay),
      ...(byUser && { users: this.userUsage(people, threads.values(), byUser) }),
      models: [...models.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      threads: [...threads.values()].sort((a, b) => (b.estimatedCostUsd ?? 0) - (a.estimatedCostUsd ?? 0) || b.totalTokens - a.totalTokens || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)),
      pricing: { source: pricing.source, fetchedAt: pricing.fetchedAt, stale: pricing.stale }, since, until: now };
  }

  private userUsage(people: UsagePerson[], threads: Iterable<WebUsageReport["threads"][number]>,
    models: Map<number, Map<string, WebModelUsage>>): WebUserUsage[] {
    const games = new Map<number, WebUserUsage["minecraft"]>();
    const totals = new Map<number, WebUsageTotals>();
    for (const thread of threads) {
      const bucket = totals.get(thread.userId) ?? emptyUsage();
      addUsage(bucket, thread);
      totals.set(thread.userId, bucket);
      if (thread.minecraft) games.set(thread.userId, { ...thread.minecraft, totalTokens: thread.totalTokens,
        estimatedCostUsd: thread.estimatedCostUsd, missingUsageTurns: thread.missingUsageTurns, unpricedTurns: thread.unpricedTurns });
    }
    return people.map(person => {
      const id = person.tg_id;
      const usage = totals.get(id);
      let topModel: WebUserUsage["topModel"] = null;
      for (const model of models.get(id)?.values() ?? []) {
        if (model.totalTokens <= (topModel?.totalTokens ?? 0)) continue;
        const { provider, model: name, fastMode, unknownFastModeCalls, totalTokens } = model;
        topModel = { provider, model: name, fastMode, unknownFastModeCalls, totalTokens };
      }
      return { id, name: person.first_name, username: person.username, topModel, minecraft: games.get(id),
        settings: { language: person.lang, memoryEnabled: !!person.memory_enabled, streaming: !!person.stream_mode },
        totalTokens: usage?.totalTokens ?? 0, estimatedCostUsd: usage ? usage.estimatedCostUsd : 0,
        missingUsageTurns: usage?.missingUsageTurns ?? 0, unpricedTurns: usage?.unpricedTurns ?? 0 };
    });
  }
}

function mergeModels(items: WebModelUsage[]): WebModelUsage[] {
  const models = new Map<string, WebModelUsage>();
  for (const item of items) mergeModel(models, item);
  return [...models.values()].sort((a, b) => b.totalTokens - a.totalTokens);
}

function modelBucket(models: Map<string, WebModelUsage>, { provider, model, fastMode }: Pick<WebModelUsage, "provider" | "model" | "fastMode">) {
  const key = JSON.stringify([provider, model, fastMode]);
  let bucket = models.get(key);
  if (!bucket) {
    bucket = { ...emptyUsage(), provider, model, fastMode };
    models.set(key, bucket);
  }
  return bucket;
}

function mergeModel(models: Map<string, WebModelUsage>, item: WebModelUsage) {
  addUsage(modelBucket(models, item), item);
}
