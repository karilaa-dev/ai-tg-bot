import { startPoll, type PollState, type RequestState } from "./request-state.js";
import { useEffect, useId, useRef, useState } from "react";
import { Collapsible } from "@base-ui/react/collapsible";
import { Select } from "@cloudflare/kumo/components/select";
import { AdminHeader } from "./admin-page.js";
import { IconArrowUpRight, IconChartBar, IconChevronDown, IconCpu, IconRefresh } from "@tabler/icons-react";
import type { ChatSchedule } from "../chat-types.js";
import type { ThreadComputer, WebMessageUsage, WebModelUsage, WebUsageReport, WebUsageTotals, WebUserUsage } from "../types.js";
import { usageEstimate, userLabel } from "../types.js";
import { englishLanguageNames } from "../../locales.js";
import { Button } from "@cloudflare/kumo/components/button";
import { apiJson } from "./api.js";

const number = (n: number) => n.toLocaleString();
const compact = (n: number) => Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n);
const money = (n: number | null) => n === null ? "—" : n > 0 && n < 0.0001 ? "<$0.0001" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 4 : 2 })}`;
const periods = [
  { value: 7, label: "Last 7 days" },
  { value: 30, label: "Last 30 days" },
  { value: 90, label: "Last 90 days" },
  { value: 0, label: "All time" },
];

function duration(ms: number) {
  if (ms < 1000) return "<1s";
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

export function ComputerLabel({ computer }: { computer: ThreadComputer }) {
  const os = { linux: "Linux", macos: "macOS", windows: "Windows" }[computer.platform];
  return <span><bdi>{computer.name}</bdi> · {os} · {computer.mode === "full" ? "Full access" : "Auto"}</span>;
}

function vmSummary(vm: NonNullable<WebUsageTotals["vm"]>, reply = false) {
  if (!vm.operations) return "No VM";
  const starts = reply && vm.starts < 2
    ? vm.starts ? "VM started" : "VM reused"
    : `${number(vm.starts)} VM ${vm.starts === 1 ? "start" : "starts"}`;
  return `${starts} · ${duration(vm.activeMs)}`;
}

const modelKey = (model: WebModelUsage) => JSON.stringify([model.provider, model.model, model.fastMode]);

function modelName(model: WebModelUsage) {
  return model.model + (model.fastMode ? " · Fast" : "");
}

function hasUsage(usage: WebUsageTotals) {
  return usage.totalTokens > 0 || !!usage.estimatedCostUsd || !!usage.vm?.operations || !!usage.modalCost?.usd;
}

const modalBasis = {
  reported: "Modal costs are shown before credits and reservations.",
  allocated: "Thread estimates split each user’s daily Modal cost by active VM time (UTC).",
  estimated: "For missing charges, estimates use active time at base rates and exclude idle time and bursts.",
};

function modalMoney(cost: NonNullable<WebUsageTotals["modalCost"]>) {
  return money(cost.usd) + (cost.basis === "reported" ? "" : " est.");
}

function ModalNote({ report }: { report: WebUsageReport }) {
  const cost = report.totals.modalCost;
  if (!cost && !report.modalCostsIncomplete) return null;
  return <p className="usage-modal-note">
    {report.modalCostsIncomplete && "Some days of Modal billing data are unavailable. "}
    {cost && modalBasis.reported} {cost?.basis === "estimated" && modalBasis.estimated}{" "}
    {report.threads.some(thread => thread.modalCost && !thread.minecraft) && modalBasis.allocated}{" "}
    {report.threads.some(thread => thread.minecraft?.sessions) && "Minecraft uses its own charges or an estimate for the time the player was connected."}{" "}
    {!!report.unassignedModalCostUsd && `The total includes ${money(report.unassignedModalCostUsd)} from days without recorded thread activity.`}
  </p>;
}

function Tokens({ usage }: { usage: Pick<WebUsageTotals, "totalTokens"> }) {
  return <span title={number(usage.totalTokens)}>{compact(usage.totalTokens)}</span>;
}

function estimatedTotal(usage: Parameters<typeof usageEstimate>[0], incomplete?: boolean) {
  const { usd, partial } = usageEstimate(usage, incomplete);
  return usd === null ? "Unavailable" : money(usd) + (partial ? " · Partial" : "");
}

function playerTime({ sessions, activeMs }: { sessions: number; activeMs: number }) {
  return sessions ? `${number(sessions)} ${sessions === 1 ? "session" : "sessions"} · ${duration(activeMs)} connected` : "Offline chat";
}

function topModelName(model: WebUserUsage["topModel"]) {
  if (!model) return "—";
  return model.model + (model.fastMode ? " · Fast" : model.unknownFastModeCalls ? "" : " · Standard");
}

function UserTable({ users, openUser }: { users: WebUserUsage[]; openUser: (id: number) => void }) {
  return <section className="usage-section">
    <h3>By user</h3>
    <div className="usage-table-scroll usage-people"><table className="usage-table" aria-label="Usage by user">
      <thead><tr><th>User</th><th className="usage-preferences">Top model by tokens</th>
        <th className="usage-preferences">Current settings</th><th>Est. total</th></tr></thead>
      <tbody>{users.map(user => {
        const { language, memoryEnabled, streaming } = user.settings;
        const settings = `${englishLanguageNames[language]} · Memory ${memoryEnabled ? "on" : "off"} · Streaming ${streaming ? "on" : "off"}`;
        const top = topModelName(user.topModel);
        return <tr key={user.id}>
          <td><button className="usage-thread-link" onClick={() => openUser(user.id)}><bdi>{userLabel(user)}</bdi></button>
            <small><Tokens usage={user} /> tokens</small>
            {user.topModel && <small className="usage-compact">Top model · {top}</small>}
            <small className="usage-compact">Current · {settings}</small></td>
          <td className="usage-preferences" title={user.topModel?.provider}>{top}
            {user.topModel && <small><Tokens usage={user.topModel} /> tokens</small>}</td>
          <td className="usage-preferences">{settings}</td>
          <td><strong>{estimatedTotal(user)}</strong>
            <small>Models {money(user.estimatedCostUsd)}</small>
            {(user.modalCost || user.modalCostsIncomplete) && <small>Modal {user.modalCost ? modalMoney(user.modalCost) : "—"}</small>}
            {user.minecraft && <small>Includes Minecraft · {estimatedTotal(user.minecraft)}</small>}
          </td>
        </tr>;
      })}</tbody>
    </table></div>
  </section>;
}

function ModelTable({ models }: { models: WebModelUsage[] }) {
  return <div className="usage-table-scroll"><table className="usage-table model-table">
    <thead><tr><th>Model</th><th>Tokens</th><th>Cost</th></tr></thead>
    <tbody>{models.filter(hasUsage).map(model =>
      <tr key={modelKey(model)}>
        <td title={model.provider}>{modelName(model)}</td>
        <td><Tokens usage={model} /></td><td>{money(model.estimatedCostUsd)}</td>
      </tr>)}</tbody>
  </table></div>;
}

export function MessageUsage({ usage }: { usage?: WebMessageUsage | null }) {
  if (!usage || !hasUsage(usage)) return null;
  const models = usage.models.filter(hasUsage);
  const vm = usage.vm;
  return <div className="admin-message-usage">
    {models.map(model => <span key={modelKey(model)} title={model.provider}>
      {modelName(model)} · <Tokens usage={model} /> tokens{model.estimatedCostUsd !== null && ` · ${money(model.estimatedCostUsd)}`}
    </span>)}
    {!models.length && usage.totalTokens > 0 && <span><Tokens usage={usage} /> tokens{usage.estimatedCostUsd !== null && ` · ${money(usage.estimatedCostUsd)}`}</span>}
    {usage.computer ? <ComputerLabel computer={usage.computer} /> : vm && <span>{vmSummary(vm, true)}</span>}
  </div>;
}

export function ThreadUsage({ threadId, computer, initiallyOpen = false }: { threadId: string; computer?: ThreadComputer; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  useEffect(() => setOpen(initiallyOpen), [threadId, initiallyOpen]);
  const { report, error, retry } = useUsageReport(null, threadId, 0);
  if (!report || !hasUsage(report.totals)) {
    return <div className="thread-usage"><div>
      {error ? <div className="failure" role="alert">{error}<Button onClick={retry}>Retry</Button></div>
        : <div className="thread-usage-summary" role="status">{report ? "No usage recorded" : "Loading usage…"}</div>}
    </div></div>;
  }
  const { totals, models } = report;
  const metrics = <>
    <span className="thread-usage-label"><IconChartBar size={16} aria-hidden="true" />Thread usage</span>
    {totals.totalTokens > 0 && <span className="thread-usage-metric"><strong><Tokens usage={totals} /></strong> tokens</span>}
    {totals.estimatedCostUsd !== null && <span className="thread-usage-metric">Models <strong>{money(totals.estimatedCostUsd)}</strong></span>}
    {totals.modalCost && <span className="thread-usage-metric" title={modalBasis[totals.modalCost.basis]}>Modal <strong>{modalMoney(totals.modalCost)}</strong></span>}
    {computer ? <span className="thread-usage-metric"><ComputerLabel computer={computer} /></span>
      : totals.vm && <span className="thread-usage-metric thread-usage-vm"><IconCpu size={16} aria-hidden="true" /><strong>{vmSummary(totals.vm)}</strong></span>}
  </>;
  return <div className="thread-usage">
    {error && <div className="failure" role="alert">{error}<Button onClick={retry}>Retry</Button></div>}
    <Collapsible.Root open={open} onOpenChange={setOpen}>
      {models.some(hasUsage) || totals.modalCost ? <>
        <Collapsible.Trigger className="thread-usage-summary">
          {metrics}
          <span className="thread-usage-toggle">{open ? "Less" : "Details"}<IconChevronDown size={16} aria-hidden="true" /></span>
        </Collapsible.Trigger>
        <Collapsible.Panel><div className="detail-scroll" tabIndex={0} role="region" aria-label="Thread models">
          {models.some(hasUsage) && <ModelTable models={models} />}
          {totals.modalCost && <p className="usage-modal-note">{modalBasis.allocated} {totals.modalCost.basis === "estimated" && modalBasis.estimated}</p>}
        </div></Collapsible.Panel>
      </> : <div className="thread-usage-summary">{metrics}</div>}
    </Collapsible.Root>
  </div>;
}

export function ProfileUsage({ userId }: { userId: number }) {
  const { report } = useUsageReport(userId, null, 0);
  if (!report) return null;
  const { totals } = report;
  const game = report.threads.find(t => t.minecraft);
  return <>
    <div><dt>Est. total</dt><dd>{estimatedTotal(totals, report.modalCostsIncomplete)}</dd></div>
    {game?.minecraft && <div><dt>Includes Minecraft</dt><dd>{estimatedTotal(game, game.minecraft.modalCostsIncomplete)}</dd>
      <p>{playerTime(game.minecraft)}</p></div>}
    {report.models[0]?.totalTokens ? <div><dt>Top model by tokens</dt><dd>{topModelName(report.models[0])}</dd></div> : null}
    <div><dt>Tokens</dt><dd><Tokens usage={totals} /></dd></div>
    {totals.estimatedCostUsd !== null && <div><dt>Model cost</dt><dd>{money(totals.estimatedCostUsd)}</dd></div>}
    {totals.modalCost && <div title={modalBasis[totals.modalCost.basis]}><dt>Modal sandboxes</dt><dd>{money(totals.modalCost.usd)}</dd>
      <p>{totals.modalCost.basis === "estimated" ? "Estimated" : report.modalCostsIncomplete ? "Partial" : "Before credits"}</p></div>}
    {totals.vm && <div><dt>VM starts</dt><dd>{number(totals.vm.starts)}</dd>
      {!!totals.vm.operations && <p>{duration(totals.vm.activeMs)} active</p>}</div>}
  </>;
}

function useUsageReport(userId: number | null, threadId: string | null, days: number, minecraftOnly = false) {
  const [report, setReport] = useState<WebUsageReport | null>(null);
  const [poll, setPoll] = useState<PollState<string>>({ kind: "ready" });
  const error = "error" in poll ? poll.error : "";
  const busy = poll.kind === "loading" || poll.kind === "retrying";
  const [revision, setRevision] = useState(0);
  useEffect(() => { setReport(null); setPoll({ kind: "ready" }); }, [userId, threadId, days, minecraftOnly]);
  useEffect(() => {
    const controller = new AbortController();
    let fetching = false;
    const load = async () => {
      if (fetching || document.hidden) return;
      fetching = true; setPoll(startPoll);
      try {
        const query = new URLSearchParams({ days: String(days) });
        if (userId) query.set("user", String(userId));
        if (minecraftOnly) query.set("scope", "minecraft");
        if (threadId) query.set("thread", String(threadId));
        const value = await apiJson<WebUsageReport>(`/api/usage?${query}`, { signal: controller.signal });
        if (!controller.signal.aborted) { setReport(value); setPoll({ kind: "ready" }); }
      } catch (err) { if (!controller.signal.aborted) setPoll({ kind: "failed", error: err instanceof Error ? err.message : "Could not load usage." }); }
      finally { fetching = false; }
    };
    void load();
    const timer = setInterval(() => void load(), 30_000);
    const visible = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [userId, threadId, days, minecraftOnly, revision]);
  return { report, error, busy, retry: () => setRevision(n => n + 1) };
}

function PricingControls({ pricing, reload }: { pricing: WebUsageReport["pricing"]; reload: () => void }) {
  const [refresh, setRefresh] = useState<RequestState<string> | { kind: "success"; fetchedAt: number }>({ kind: "idle" });
  const pending = refresh.kind === "pending";
  const refreshed = refresh.kind === "success" && refresh.fetchedAt === pricing.fetchedAt;
  async function refreshPrices() {
    setRefresh({ kind: "pending" });
    try {
      const { fetchedAt } = await apiJson<{ fetchedAt: number }>("/api/admin/usage/refresh-prices", { method: "POST" });
      setRefresh({ kind: "success", fetchedAt });
      reload();
    } catch (error) {
      setRefresh({ kind: "failed", error: error instanceof Error ? error.message : "Could not refresh prices." });
    }
  }
  return <div className="usage-pricing">
    {refreshed && <span role="status">Prices refreshed</span>}
    <Button variant="ghost" size="sm" onClick={refreshPrices} disabled={pending} icon={<IconRefresh size={16} aria-hidden="true" />}>
      {pending ? "Refreshing prices…" : "Refresh prices"}
    </Button>
    {refresh.kind === "failed" && <div role="alert" className="failure">{refresh.error}</div>}
  </div>;
}

export function UsageDashboard({ userId, title, back, days, setDays, all, openUser, openThread }: {
  userId: number | null; title: string; back: () => void; all: () => void;
  days: number; setDays: (days: number) => void; openUser: (id: number) => void;
  openThread: (userId: number, threadId: string, showUsage: boolean) => void;
}) {
  const { report, error, busy, retry } = useUsageReport(userId, null, days);
  const threads = report?.threads.filter(thread => thread.minecraft || hasUsage(thread)) ?? [];
  const names = new Map(report?.users?.map(user => [user.id, userLabel(user)]));
  const displayTitle = userId && report?.user?.id === userId ? userLabel(report.user) : title;
  return <>
    <AdminHeader title="Usage" icon={IconChartBar} description={displayTitle} back={back} refreshLabel="Refresh usage" refresh={retry} busy={busy}
      actions={<div className="usage-period">
        {userId && <Button variant="secondary" onClick={all}>All usage</Button>}
        <Select<number> aria-label="Period" items={periods} value={days} onValueChange={value => { if (value !== null) setDays(value); }} />
      </div>} />
    <div className="chat-page-scroll usage-scroll"><div className="usage-dashboard">
      {error && <div role="alert" className="failure">{error}<Button onClick={retry}>Retry</Button></div>}
      {!report && busy && <p className="loading" role="status">Loading usage…</p>}
      {report && <>
        {!hasUsage(report.totals) && !report.totals.missingUsageTurns && !report.totals.unpricedTurns
          ? <div className="notice">{report.modalCostsIncomplete ? "Modal costs unavailable. No other usage recorded." : "No usage in this period"}</div> : <>
          <div className="usage-stats">
            <div><span>Est. total</span><strong>{estimatedTotal(report.totals, report.modalCostsIncomplete)}</strong></div>
            <div><span>Tokens</span><strong><Tokens usage={report.totals} /></strong></div>
            <div><span>Model cost</span><strong>{money(report.totals.estimatedCostUsd)}</strong></div>
            {(report.totals.modalCost || report.totals.vm) && <div>
              <span>Modal sandboxes</span>
              <strong>{report.totals.modalCost ? modalMoney(report.totals.modalCost) : "—"}</strong>
              {report.totals.vm && <span>{report.totals.vm.operations ? `${vmSummary(report.totals.vm)} active` : "No recorded VM activity"}</span>}
            </div>}
            <div><span>Threads</span><strong>{number(threads.length)}</strong></div>
          </div>
          {!!(report.totals.unpricedTurns || report.totals.missingUsageTurns) &&
            <p className="usage-modal-note">Partial estimates exclude turns with missing usage and calls without a price. A dash means the amount is unavailable.</p>}
          <ModalNote report={report} />
        </>}
        {!!report.users?.length && <UserTable users={report.users} openUser={openUser} />}
        {(threads.length > 0 || hasUsage(report.totals)) && <>
          {report.models.some(hasUsage) && <section className="usage-section"><h3>By model</h3><ModelTable models={report.models} /></section>}
          <UsageGraphs daily={report.daily} />
          {threads.length > 0 && <section className="usage-section"><h3>By thread</h3>
            <div className="usage-table-scroll"><table className="usage-table">
              <thead><tr><th>Thread</th><th>Tokens</th><th>Models</th>{report.totals.modalCost && <th className="usage-modal-column">Modal</th>}</tr></thead>
              <tbody>{threads.map(thread => <tr key={thread.id}>
                <td>{thread.minecraft ? <>
                  <strong>Minecraft</strong>{names.has(thread.userId) && <> · <bdi>{names.get(thread.userId)}</bdi></>}
                  <small>{playerTime(thread.minecraft)}</small>
                  <small>Est. total · {estimatedTotal(thread, thread.minecraft.modalCostsIncomplete)}</small>
                </> : <>
                  <button className="usage-thread-link" onClick={() => openThread(thread.userId, thread.id, true)}>{thread.title}</button>
                  <small>{thread.archived ? "Archived · " : ""}<button onClick={() => openThread(thread.userId, thread.id, false)}>Messages <IconArrowUpRight aria-hidden="true" size={11} /></button>
                    {!!thread.vm?.operations && ` · ${vmSummary(thread.vm)}`}</small>
                </>}
                  {thread.modalCost && <small className="usage-modal-mobile">Modal {modalMoney(thread.modalCost)}</small>}</td>
                <td><Tokens usage={thread} /></td><td>{money(thread.estimatedCostUsd)}</td>
                {report.totals.modalCost && <td className="usage-modal-column">{thread.modalCost ? modalMoney(thread.modalCost) : "—"}</td>}
              </tr>)}</tbody>
            </table></div></section>}
        </>}
        <PricingControls pricing={report.pricing} reload={retry} />
      </>}
    </div></div>
  </>;
}

export function MinecraftCosts({ userId, days, setDays, schedule }: {
  userId: number; days: number; setDays: (days: number) => void; schedule?: ChatSchedule;
}) {
  const { report, error, retry, busy } = useUsageReport(userId, null, days, true);
  const game = report?.threads[0]?.minecraft;
  const totals = report?.totals;
  return <div className="chat-page-scroll usage-scroll">
    <div className="usage-dashboard mc-costs">
      <div className="mc-cost-heading">
        <h2>Estimated cost</h2>
        <Select<number> aria-label="Cost period" items={periods} value={days} onValueChange={value => { if (value !== null) setDays(value); }} />
        <Button variant="ghost" shape="square" aria-label="Refresh costs" onClick={retry} disabled={busy}><IconRefresh size={16} /></Button>
      </div>
      {schedule && <details className="usage-section mc-daily">
        <summary>{schedule.enabled ? "Scheduled" : "Paused"} · {schedule.title}</summary>
        <p>{schedule.intervalMinutes ? `Every ${schedule.intervalMinutes} min` : "Once"}
          {schedule.enabled && ` · Next run ${new Date(schedule.nextRunAt).toLocaleString()}`}</p>
        <p>{schedule.prompt}</p>
      </details>}
      {error && <div className="failure" role="alert">{error}<Button onClick={retry}>Retry</Button></div>}
      {!report && !error && <p role="status" className="loading">Loading costs…</p>}
      {report && totals && <>
        <div className="usage-stats">
          <div><span>Est. total</span><strong>{estimatedTotal(totals, report.modalCostsIncomplete)}</strong></div>
          <div><span>Models</span><strong>{money(totals.estimatedCostUsd)}</strong><span><Tokens usage={totals} /> tokens</span></div>
          <div><span>Player VM</span><strong>{money(totals.modalCost?.usd ?? (report.modalCostsIncomplete ? null : 0))}</strong><span>{game ? playerTime(game) : "No sessions"}</span></div>
        </div>
        {!!(totals.unpricedTurns || totals.missingUsageTurns) &&
          <p className="usage-modal-note">Partial totals exclude turns without usage or a known price. A dash marks an unavailable amount.</p>}
        <UsageGraphs key={days} daily={report.daily} costsOnly />
        {report.dailyTruncated && <p className="usage-modal-note">Daily comparisons cover the latest 365 days. The total includes all days.</p>}
        {!game && <p className="usage-modal-note">No Minecraft usage recorded in this period.</p>}
        <ModalNote report={report} />
        {game && <details className="usage-section mc-daily">
          <summary>Daily breakdown (UTC)</summary>
          <div className="usage-table-scroll"><table className="usage-table" aria-label="Daily Minecraft costs">
            <thead><tr><th>Date</th><th>Models</th><th>Player VM</th><th>Est. total</th></tr></thead>
            <tbody>{report.daily.slice().reverse().map(day => <tr key={day.date}>
              <td>{day.date}</td><td>{money(day.estimatedCostUsd)}</td><td>{money(day.modalCost?.usd ?? (day.modalCostsIncomplete ? null : 0))}</td>
              <td><strong>{estimatedTotal(day)}</strong></td>
            </tr>)}</tbody>
          </table></div>
        </details>}
        {report.models.some(hasUsage) && <section className="usage-section"><h3>By model</h3><ModelTable models={report.models} /></section>}
      </>}
    </div>
  </div>;
}

export function UsageGraphs({ daily, costsOnly = false }: { daily: WebUsageReport["daily"]; costsOnly?: boolean }) {
  const [selected, setSelected] = useState<number | null>(null);
  const id = useId();
  const chart = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(640);
  useEffect(() => {
    if (!chart.current) return;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) if (entry.contentRect.width > 0) setWidth(entry.contentRect.width);
    });
    observer.observe(chart.current);
    return () => observer.disconnect();
  }, [daily.length]);
  if (!daily.length) return null;
  const index = Math.min(selected ?? daily.length - 1, daily.length - 1);
  const day = daily[index]!;
  const height = 166, left = 70, right = 10, bottom = 24, top = 16;
  const plotWidth = Math.max(1, width - left - right), plotHeight = height - top - bottom;
  const step = plotWidth / daily.length;
  const x = (i: number) => left + step * (i + 0.5);
  const maxTokens = Math.max(1, ...daily.map(d => d.totalTokens));
  const costs = daily.map(d => usageEstimate(d));
  const peak = Math.max(0.001, ...costs.map(c => c.usd ?? 0));
  const unit = 10 ** (Math.floor(Math.log10(peak)) - 1);
  const maxCost = Math.ceil(peak / unit) * unit;
  const y = (value: number, max: number) => top + plotHeight * (1 - value / max);
  const barWidth = Math.max(0.5, Math.min(62, step * 0.68));
  const showModal = daily.some(d => d.modalCost);
  const dateLabel = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  const axes = (max: number, cost: boolean) => <>
    {[0, 0.5, 1].map(fraction => <g key={fraction}>
      <line x1={left} x2={width - right} y1={y(fraction * max, max)} y2={y(fraction * max, max)} className="usage-grid-line" />
      <text x={left - 8} y={y(fraction * max, max) + 4} textAnchor="end">
        {cost ? `$${Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 }).format(fraction * max)}` : compact(fraction * max)}
      </text>
    </g>)}
    {costsOnly && step >= 70 ? daily.map((d, i) =>
      <text key={d.date} x={x(i)} y={height - 5} textAnchor="middle">{dateLabel(d.date)}</text>) : <>
      <text x={left} y={height - 5}>{dateLabel(daily[0].date)}</text>
      {daily.length > 1 && <text x={width - right} y={height - 5} textAnchor="end">{dateLabel(daily.at(-1)!.date)}</text>}
    </>}
  </>;
  const details = (d: WebUsageReport["daily"][number]) =>
    `Total ${estimatedTotal(d)} · Models ${money(d.estimatedCostUsd)}${d.modalCost ? ` · ${costsOnly ? "Player VM" : "Modal"} ${modalMoney(d.modalCost)}` : ""} · ${number(d.totalTokens)} tokens`;
  const targets = daily.map((d, i) => <rect key={d.date} x={left + step * i} y={top} width={step} height={plotHeight}
    fill="transparent" onMouseEnter={() => setSelected(i)} onClick={() => setSelected(i)}>
    <title>{`${d.date} · ${details(d)}`}</title>
  </rect>);
  return <section className="usage-graphs" data-costs-only={costsOnly} aria-label="Daily usage graphs">
    {!costsOnly && <div className="usage-chart"><h3>Tokens per day</h3>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Daily token counts">{axes(maxTokens, false)}
        {daily.map((d, i) => <rect key={d.date} x={x(i) - Math.max(1, step * 0.7) / 2} y={y(d.totalTokens, maxTokens)}
          width={Math.max(1, step * 0.7)} height={d.totalTokens / maxTokens * plotHeight} fill="var(--primary)" />)}
        <line className="usage-cursor" x1={x(index)} x2={x(index)} y1={top} y2={height - bottom} />{targets}
      </svg>
    </div>}
    <div className="usage-chart">
      <div className="usage-cost-heading"><h3>Cost per day <small>USD · UTC</small></h3>
        {showModal && <div className="usage-legend"><span>Models</span><span>{costsOnly ? "Player VM" : "Modal"}</span></div>}
      </div>
      <svg ref={chart} viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Daily total cost in US dollars">
        {axes(maxCost, true)}
        {costs.map(({ usd, partial }, i) => {
          const model = daily[i].estimatedCostUsd ?? 0;
          const base = y(0, maxCost), split = y(model, maxCost), total = y(usd ?? 0, maxCost);
          return <g key={daily[i].date} opacity={i === index ? 1 : 0.8}>
            <rect x={x(i) - barWidth / 2} width={barWidth} y={split} height={base - split} fill="var(--primary)" />
            <rect x={x(i) - barWidth / 2} width={barWidth} y={total} height={split - total} fill="var(--usage-vm)" />
            {partial && <circle cx={x(i)} cy={total - 6} r={Math.min(3, step / 2)} stroke="currentColor" fill={usd === null ? "none" : "currentColor"} />}
          </g>;
        })}
        <line className="usage-cursor" x1={x(index)} x2={x(index)} y1={top} y2={height - bottom} />{targets}
      </svg>
      {costs.some(c => c.partial) && <p className="usage-modal-note">● Partial estimate · ○ Cost unavailable</p>}
    </div>
    <div className="usage-day-detail"><label htmlFor={id}>Inspect day <strong>{day.date}</strong></label><input id={id} type="range" min={0} max={daily.length - 1} value={index} onChange={e => setSelected(Number(e.target.value))} aria-valuetext={day.date} /><p>{details(day)}</p></div>
  </section>;
}
