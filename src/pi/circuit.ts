const THIRTY_MINUTES_MS = 30 * 60_000;
const RESET_GRACE_MS = 60_000;
const TRANSIENT_RETRY_MS = 30_000;
type CodexRoute = "main" | "helper" | "image" | "audio" | "video";
type CodexFailure = { status?: number; message?: string };
const ACCOUNT_FAILURE = /rate.?limit|quota|usage limit|refresh token|oauth|unauthori[sz]ed|forbidden/i;

const REJECTED_LOGIN = "Codex OAuth sign-in required";
export function loginRejected({ status, message = "" }: CodexFailure) {
  return status === 401 || message.includes(REJECTED_LOGIN)
    || /\b(?:invalid_grant|refresh_token_(?:expired|reused|revoked)|token_invalidated|invalid_token)\b|\b401\s+unauthori[sz]ed\b|Codex token refresh failed \(40[01]\)/i.test(message);
}

/** Preserve a rejected refresh without forwarding OAuth response bodies. */
export function codexAuthError(message?: string) {
  return new Error(loginRejected({ message }) ? REJECTED_LOGIN : "Codex OAuth is unavailable.");
}

type CodexAttempt =
  | { allowed: true; probe: boolean; recordSuccess(): void; recordFailure(resetAt?: number, error?: CodexFailure): void; release(): void }
  | { allowed: false; retryAt: number };

type Cooldown = { blockedUntil: number; nextProbeAt: number };
type CircuitState =
  | { phase: "closed" }
  | { phase: "open"; cooldown: Cooldown }
  | { phase: "half_open"; cooldown: Cooldown; probeId: number };

/** One single-flight recovery probe per cooldown. */
class CooldownGate {
  signInRequired = false;
  private circuit: CircuitState = { phase: "closed" };
  private nextAttemptId = 0;
  private lastSuccessfulAttemptId = 0;
  private failureGeneration = 0;

  constructor(private readonly now: () => number, private readonly transient = false) {}

  reset(): void {
    // Requests made with the previous login cannot reopen the reset circuit.
    this.recordSuccess(this.nextAttemptId);
  }

  acquire(): CodexAttempt {
    const now = this.now();
    const state = this.circuit;
    if (state.phase === "half_open" || (state.phase === "open" && now < state.cooldown.nextProbeAt)) {
      return { allowed: false, retryAt: state.cooldown.nextProbeAt };
    }
    return this.startAttempt(state.phase === "open" ? state.cooldown : undefined);
  }

  // A passive observation shares the login and ordering guards, but never
  // claims a recovery probe or clears a cooldown on success.
  observeFailure() {
    return this.startAttempt().recordFailure;
  }

  private startAttempt(recovery?: Cooldown): Extract<CodexAttempt, { allowed: true }> {
    const id = ++this.nextAttemptId;
    const generation = this.failureGeneration;
    if (recovery) this.circuit = { phase: "half_open", cooldown: recovery, probeId: id };
    let settled = false;
    const release = () => {
      settled = true;
      if (this.circuit.phase === "half_open" && this.circuit.probeId === id) {
        this.circuit = { phase: "open", cooldown: this.circuit.cooldown };
      }
    };
    const settle = () => {
      if (settled) return false;
      release();
      return id > this.lastSuccessfulAttemptId;
    };
    return {
      allowed: true, probe: !!recovery,
      recordSuccess: () => {
        if (settle() && generation === this.failureGeneration) this.recordSuccess(id);
      },
      recordFailure: (resetAt, failure) => {
        // Overlapping account rejections can extend the shared wait. A
        // transient route keeps its first failure until a fresh probe.
        if (!settle() || (this.transient && generation !== this.failureGeneration)) return;
        if (failure && loginRejected(failure)) this.signInRequired = true;
        this.recordFailure(resetAt);
      },
      release,
    };
  }

  private recordSuccess(id: number): void {
    this.lastSuccessfulAttemptId = id;
    this.signInRequired = false;
    this.circuit = { phase: "closed" };
  }

  private recordFailure(resetAt?: number): void {
    this.failureGeneration++;
    const now = this.now();
    const knownReset = resetAt !== undefined && Number.isFinite(resetAt) && resetAt > now;
    if (this.transient) {
      const retryAt = knownReset ? resetAt : now + TRANSIENT_RETRY_MS;
      this.circuit = { phase: "open", cooldown: { blockedUntil: retryAt, nextProbeAt: retryAt } };
      return;
    }
    const effectiveReset = knownReset ? resetAt : now + THIRTY_MINUTES_MS;
    const blockedUntil = Math.max(this.circuit.phase === "closed" ? 0 : this.circuit.cooldown.blockedUntil, effectiveReset);
    const nextProbeAt = knownReset && effectiveReset - now <= THIRTY_MINUTES_MS
      ? effectiveReset + RESET_GRACE_MS
      : Math.min(effectiveReset, now + THIRTY_MINUTES_MS);
    const existingProbeAt = this.circuit.phase === "closed" ? 0 : this.circuit.cooldown.nextProbeAt;
    this.circuit = { phase: "open", cooldown: { blockedUntil, nextProbeAt: Math.max(existingProbeAt, nextProbeAt) } };
  }

  state(): { open: boolean; blockedUntil: number; nextProbeAt: number; probeActive: boolean } {
    return {
      open: this.circuit.phase !== "closed",
      ...(this.circuit.phase === "closed" ? { blockedUntil: 0, nextProbeAt: 0 } : this.circuit.cooldown),
      probeActive: this.circuit.phase === "half_open",
    };
  }
}

/** Authentication and quota are shared. A stalled auxiliary request should
 * only cool down its own route. Explicit overrides still block every route. */
export class CodexCircuitBreaker {
  private readonly account: CooldownGate;
  private readonly routes: Record<CodexRoute, CooldownGate>;

  constructor(now: () => number = Date.now) {
    this.account = new CooldownGate(now);
    this.routes = {
      main: new CooldownGate(now, true), helper: new CooldownGate(now, true),
      image: new CooldownGate(now, true),
      audio: new CooldownGate(now, true), video: new CooldownGate(now, true),
    };
  }

  get signInRequired() { return this.account.signInRequired; }

  reset(): void {
    this.account.reset();
    for (const gate of Object.values(this.routes)) gate.reset();
  }

  state(route: CodexRoute = "main") {
    const shared = this.account.state();
    return shared.open ? shared : this.routes[route].state();
  }

  observeAccountRejection() {
    return this.account.observeFailure();
  }

  acquire(route: CodexRoute = "main"): CodexAttempt {
    const shared = this.account.acquire();
    if (!shared.allowed) return shared;
    const local = this.routes[route].acquire();
    if (!local.allowed) {
      shared.release();
      return local;
    }
    return {
      allowed: true,
      probe: shared.probe || local.probe,
      recordSuccess() { local.recordSuccess(); shared.recordSuccess(); },
      recordFailure(resetAt, failure) {
        if (!failure || loginRejected(failure) || failure.status === 403 || failure.status === 429
          || ACCOUNT_FAILURE.test(failure.message ?? "")) {
          local.release();
          shared.recordFailure(resetAt, failure);
        } else {
          shared.release();
          local.recordFailure(resetAt);
        }
      },
      release() { local.release(); shared.release(); },
    };
  }
}

export function retryableCodexError(input: CodexFailure): boolean {
  if (loginRejected(input)) return true;
  const status = input.status;
  const text = input.message?.toLowerCase() ?? "";
  if (/context|maximum.*tokens|content policy|safety|invalid request|tool.*(error|failed)/i.test(text)) return false;
  if (status === 403 || status === 408 || status === 429) return true;
  if (status === 500 || status === 502 || status === 503 || status === 504) return true;
  if (!text) return false;
  return ACCOUNT_FAILURE.test(text) || /network|fetch failed|socket|timeout|timed out|econn|enotfound|service unavailable|gateway/i.test(text);
}

export function resetAtFromHeaders(headers: Record<string, string> | undefined, now = Date.now(), status?: number): number | undefined {
  if (!headers) return undefined;
  const retryAfter = header(headers, "retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return now + seconds * 1000;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return date;
  }
  // A gateway error or an interrupted 200 stream can carry unrelated quota
  // headers. Only Retry-After is a backoff instruction for these responses.
  if (status !== undefined && status !== 429 && status !== 403) return undefined;
  for (const name of ["x-ratelimit-reset", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
    const value = header(headers, name);
    if (!value) continue;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      if (numeric > 10_000_000_000) return numeric;
      if (numeric > 1_000_000_000) return numeric * 1000;
      if (numeric >= 0) return now + numeric * 1000;
    }
    const duration = parseDuration(value);
    if (duration !== undefined) return now + duration;
  }
  return undefined;
}

function header(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function parseDuration(value: string): number | undefined {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h)$/i);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const multiplier = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  return amount * multiplier;
}
