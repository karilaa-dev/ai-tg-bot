import { AsyncLocalStorage } from "node:async_hooks";
import { asRecord, numberField } from "../util/records.js";

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface VmUsage {
  starts: number;
  operations: number;
  activeMs: number;
}

export interface InferenceUsageDelta {
  vm?: VmUsage;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheReadRatio: number | null;
  /** Per-call counts retain model switches and context pricing tiers. */
  calls?: InferenceUsageCall[];
}

export interface InferenceUsageMetadata {
  /** Whether this request used the bot's Codex fast-mode setting. Absent in older records. */
  fastMode?: boolean;
  requestedServiceTier?: string;
  /** The tier returned by the provider, which can differ from the requested tier. */
  serviceTier?: string;
  cacheReadReported?: boolean;
  cacheWriteReported?: boolean;
  /** Subset of cacheWriteTokens with extended OpenAI retention. */
  cacheWrite12hTokens?: number;
  /** Cacheable prompt and matching prefix sizes, separate from provider usage. */
  codexCache?: { eligible: number; matched: number };
  /** Distinguishes a provider total from a local estimate. */
  costReported?: boolean;
  source?: string;
}

export interface InferenceUsageCall extends InferenceUsageMetadata {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number;
  /** Included in outputTokens, never added to the total again. */
  reasoningTokens?: number;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  /** Summaries/tools may report multiple calls without model attribution. */
  aggregate?: boolean;
}

// Codex emits the last model call alongside a cumulative thread counter. The
// latter identifies repeated notifications, never the amount to charge.
export function codexUsageUpdate(value: unknown) {
  const usage = asRecord(value);
  const last = asRecord(usage?.last);
  const total = numberField(asRecord(usage?.total), "totalTokens");
  if (!last || !total || total < 0 || !Number.isSafeInteger(total)) return;
  const tokens = (name: string) => Math.max(0, numberField(last, name) ?? 0);
  const cacheReadTokens = tokens("cachedInputTokens"), cacheWriteTokens = tokens("cacheWriteInputTokens");
  return { total, lastTokens: tokens("totalTokens"), counts: {
    inputTokens: Math.max(0, tokens("inputTokens") - cacheReadTokens - cacheWriteTokens),
    outputTokens: tokens("outputTokens"), cacheReadTokens, cacheWriteTokens,
    cacheReadReported: true, cacheWriteReported: true, reasoningTokens: tokens("reasoningOutputTokens"),
  } };
}

const activeUsage = new AsyncLocalStorage<InferenceUsageCollector>();

/** Captures provider calls even if a failed attempt or summary never becomes a session entry. */
export class InferenceUsageCollector {
  private readonly calls: InferenceUsageCall[] = [];
  private readonly vm: VmUsage = { starts: 0, operations: 0, activeMs: 0 };
  private vmOperations = 0;
  private vmActiveSince = 0;
  private closed = false;

  run<T>(work: () => Promise<T>): Promise<T> {
    return activeUsage.run(this, async () => {
      try { return await work(); }
      finally {
        if (this.vmOperations > 0) this.vm.activeMs += Math.round(performance.now() - this.vmActiveSince);
        this.closed = true;
      }
    });
  }

  record(source: InferenceUsageCall): void {
    if (!this.closed) this.calls.push(source);
  }

  beginVmOperation(created: boolean) {
    if (this.closed) return;
    if (created) this.vm.starts++;
    this.vm.operations++;
    // The App Server remains active while it calls back into the same VM
    // for previews, file transfers and other host-managed tools.
    if (this.vmOperations++ === 0) this.vmActiveSince = performance.now();
    return () => {
      if (!this.closed && --this.vmOperations === 0) this.vm.activeMs += Math.round(performance.now() - this.vmActiveSince);
    };
  }

  usage(): InferenceUsageDelta {
    const totals = inferenceUsageFromCalls(this.calls.map(call => ({ ...call, cost: call.cost && { ...call.cost } })));
    return { ...totals, vm: { ...this.vm } };
  }
}

/** Only work in the prompt's async context belongs to the reply. */
export function beginVmOperation(created: boolean) {
  return activeUsage.getStore()?.beginVmOperation(created);
}

export function recordInferenceUsage(call: InferenceUsageCall) {
  activeUsage.getStore()?.record(call);
}

export function inferenceUsageFromCalls(calls: InferenceUsageCall[]): InferenceUsageDelta {
  const total = calls.reduce((sum, call) => ({
    input: sum.input + call.inputTokens, output: sum.output + call.outputTokens,
    cacheRead: sum.cacheRead + call.cacheReadTokens, cacheWrite: sum.cacheWrite + call.cacheWriteTokens, total: 0,
  }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
  return { ...inferenceUsageDelta({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, total), calls };
}

export function inferenceUsageDelta(
  before: TokenTotals,
  after: TokenTotals,
): InferenceUsageDelta {
  const inputTokens = nonNegativeDelta(before.input, after.input);
  const outputTokens = nonNegativeDelta(before.output, after.output);
  const cacheReadTokens = nonNegativeDelta(before.cacheRead, after.cacheRead);
  const cacheWriteTokens = nonNegativeDelta(before.cacheWrite, after.cacheWrite);
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    cacheReadRatio: promptTokens > 0
      ? Math.round((cacheReadTokens / promptTokens) * 10_000) / 10_000
      : null,
  };
}

function nonNegativeDelta(before: number, after: number): number {
  return Math.max(0, after - before);
}
