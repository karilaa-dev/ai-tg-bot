import { describe, expect, it } from "vitest";
import { codexAuthError, CodexCircuitBreaker, resetAtFromHeaders, retryableCodexError } from "../../src/pi/circuit.js";

function acquire(circuit: CodexCircuitBreaker) {
  const attempt = circuit.acquire();
  if (!attempt.allowed) throw new Error("Expected an allowed attempt");
  return attempt;
}

describe("CodexCircuitBreaker", () => {
  it("tracks rejected logins through cooldown until a successful probe", () => {
    let now = 1000;
    const circuit = new CodexCircuitBreaker(() => now);
    const error = codexAuthError("OpenAI Codex token refresh failed (400): invalid_grant private-info");
    expect(error.message).not.toContain("private-info");
    acquire(circuit).recordFailure(undefined, { message: error.message });
    expect(circuit.signInRequired).toBe(true);
    now = circuit.state().nextProbeAt;
    acquire(circuit).recordSuccess();
    expect(circuit.signInRequired).toBe(false);
  });

  it.each([{ status: 429 }, { status: 403 }, { message: "quota exhausted" }, { message: "OAuth refresh network timeout" }])(
    "does not treat %j as a logout", failure => {
      const circuit = new CodexCircuitBreaker();
      acquire(circuit).recordFailure(undefined, failure);
      expect(circuit.signInRequired).toBe(false);
    });

  it("isolates transient route failures, permits one local probe and respects credential resets", () => {
    let now = 1_000;
    const circuit = new CodexCircuitBreaker(() => now);
    const helper = circuit.acquire("helper");
    if (!helper.allowed) throw new Error("Expected helper attempt");
    helper.recordFailure(undefined, { message: "network timeout" });
    expect(circuit.acquire("helper")).toEqual({ allowed: false, retryAt: now + 30_000 });
    expect(circuit.state("main").open).toBe(false);
    expect(circuit.state("image").open).toBe(false);
    acquire(circuit).recordSuccess();
    now += 30_000;
    const probe = circuit.acquire("helper");
    if (!probe.allowed) throw new Error("Expected helper recovery probe");
    expect(probe.probe).toBe(true);
    expect(circuit.acquire("helper").allowed).toBe(false);
    expect(circuit.acquire("main").allowed).toBe(true);
    circuit.reset();
    probe.recordFailure(undefined, { status: 503 });
    expect(circuit.state("helper").open).toBe(false);
  });

  it.each([{ status: 429 }, { status: 401 }, { message: "quota exhausted" }, { message: "OAuth refresh token failed" }])(
    "shares account failures across all routes for %j", failure => {
      const circuit = new CodexCircuitBreaker();
      const attempt = circuit.acquire("audio");
      if (!attempt.allowed) throw new Error("Expected audio attempt");
      attempt.recordFailure(undefined, failure);
      for (const route of ["main", "helper", "audio", "video", "image"] as const) {
        expect(circuit.acquire(route).allowed).toBe(false);
      }
    });

  it("ignores compaction rejections from an obsolete login or before a newer success", () => {
    const circuit = new CodexCircuitBreaker();
    const previousLogin = circuit.observeAccountRejection();
    circuit.reset();
    previousLogin(undefined, { status: 401 });
    expect(circuit.signInRequired).toBe(false);
    expect(circuit.state().open).toBe(false);
    const older = circuit.observeAccountRejection();
    acquire(circuit).recordSuccess();
    older(undefined, { status: 401 });
    expect(circuit.signInRequired).toBe(false);
    expect(circuit.state().open).toBe(false);
  });

  it("lets compaction extend an account wait without shortening it or taking the recovery probe", () => {
    let now = 1_000;
    const circuit = new CodexCircuitBreaker(() => now);
    acquire(circuit).recordFailure(now + 120_000);
    const original = circuit.state();
    circuit.observeAccountRejection()(now + 10_000);
    expect(circuit.state()).toEqual(original);
    circuit.observeAccountRejection()(now + 900_000);
    expect(circuit.state("helper").nextProbeAt).toBe(now + 960_000);
    now += 960_000;
    const reject = circuit.observeAccountRejection();
    const probe = acquire(circuit);
    expect(probe.probe).toBe(true);
    expect(circuit.state().probeActive).toBe(true);
    reject(now + 60_000);
    probe.recordSuccess();
    expect(circuit.acquire("helper")).toEqual({ allowed: false, retryAt: now + 120_000 });
  });

  it.each([
    { probeSeconds: 10, compactionSeconds: 900, probeFirst: true },
    { probeSeconds: 10, compactionSeconds: 900, probeFirst: false },
    { probeSeconds: 900, compactionSeconds: 10, probeFirst: true },
    { probeSeconds: 900, compactionSeconds: 10, probeFirst: false },
  ])("keeps the longer overlapping account rejection for %j", ({ probeSeconds, compactionSeconds, probeFirst }) => {
    let now = 1_000;
    const circuit = new CodexCircuitBreaker(() => now);
    acquire(circuit).recordFailure(now + 10_000);
    now = circuit.state().nextProbeAt;
    const probe = acquire(circuit);
    const reject = circuit.observeAccountRejection();
    const rejectProbe = () => probe.recordFailure(now + probeSeconds * 1_000, { status: 429 });
    if (probeFirst) rejectProbe();
    reject(now + compactionSeconds * 1_000);
    if (!probeFirst) rejectProbe();
    const retryAt = now + 960_000;
    expect(circuit.state()).toMatchObject({ blockedUntil: now + 900_000, nextProbeAt: retryAt });
    now += 70_000;
    expect(circuit.acquire("helper")).toEqual({ allowed: false, retryAt });
    now = retryAt;
    expect(acquire(circuit).probe).toBe(true);
  });

  it.each(["recovery", "login"])("ignores a longer outstanding rejection after %s", reason => {
    let now = 1_000;
    const circuit = new CodexCircuitBreaker(() => now);
    const reject = circuit.observeAccountRejection();
    acquire(circuit).recordFailure(now + 10_000);
    now = circuit.state().nextProbeAt;
    if (reason === "login") circuit.reset();
    else acquire(circuit).recordSuccess();
    acquire(circuit).recordFailure(now + 20_000);
    reject(now + 900_000);
    expect(circuit.state().nextProbeAt).toBe(now + 80_000);
  });

  it("waits until a near reset plus one minute and permits one probe", () => {
    let now = 1_000_000;
    const circuit = new CodexCircuitBreaker(() => now);
    acquire(circuit).recordFailure(now + 10 * 60_000);

    expect(circuit.acquire()).toMatchObject({ allowed: false, retryAt: now + 11 * 60_000 });
    now += 11 * 60_000;
    const probe = acquire(circuit);
    expect(probe.probe).toBe(true);
    expect(circuit.acquire()).toMatchObject({ allowed: false });
    probe.recordSuccess();
    expect(circuit.acquire()).toMatchObject({ allowed: true, probe: false });
  });

  it("probes every thirty minutes for distant resets and assumes thirty minutes when unknown", () => {
    let now = 5_000_000;
    const circuit = new CodexCircuitBreaker(() => now);
    acquire(circuit).recordFailure(now + 2 * 60 * 60_000);
    expect(circuit.state().nextProbeAt).toBe(now + 30 * 60_000);

    now += 30 * 60_000;
    const probe = acquire(circuit);
    expect(probe.probe).toBe(true);
    probe.recordFailure();
    expect(circuit.state().nextProbeAt).toBe(now + 30 * 60_000);
  });

  it.each([false, true])("preserves cooldown when an overlapping success finishes later, success started first=%s", startedFirst => {
    const circuit = new CodexCircuitBreaker(() => 1_000);
    const first = acquire(circuit);
    const second = acquire(circuit);
    const [success, failure] = startedFirst ? [first, second] : [second, first];
    failure.recordFailure();
    const cooldown = circuit.state();
    success.recordSuccess();
    expect(circuit.state()).toEqual(cooldown);
    expect(circuit.acquire()).toMatchObject({ allowed: false });
  });

  it("ignores an older failure after a newer request succeeds", () => {
    const circuit = new CodexCircuitBreaker();
    const older = acquire(circuit);
    acquire(circuit).recordSuccess();
    older.recordFailure();
    expect(circuit.state().open).toBe(false);
  });

  it("still opens for a newer request failure after an older success", () => {
    const circuit = new CodexCircuitBreaker();
    const older = acquire(circuit);
    const newer = acquire(circuit);
    older.recordSuccess();
    newer.recordFailure();
    expect(circuit.state().open).toBe(true);
  });

  it("does not let an old request change a recovery probe or its result", () => {
    let now = 1_000;
    const circuit = new CodexCircuitBreaker(() => now);
    const older = acquire(circuit);
    const overlapping = acquire(circuit);
    acquire(circuit).recordFailure();
    now = circuit.state().nextProbeAt;
    const probe = acquire(circuit);
    older.recordSuccess();
    older.release();
    expect(circuit.state().probeActive).toBe(true);
    expect(circuit.acquire()).toMatchObject({ allowed: false });
    probe.recordSuccess();
    overlapping.recordFailure();
    expect(circuit.state()).toMatchObject({ open: false, probeActive: false });
  });

  it("releases only the owning probe and ignores outcomes after release or settlement", () => {
    let now = 1_000;
    const circuit = new CodexCircuitBreaker(() => now);
    const failure = acquire(circuit);
    failure.recordFailure();
    failure.recordSuccess();
    expect(circuit.state().open).toBe(true);
    now = circuit.state().nextProbeAt;
    const cancelled = acquire(circuit);
    cancelled.release();
    const probe = acquire(circuit);
    cancelled.release();
    cancelled.recordSuccess();
    cancelled.recordFailure();
    expect(circuit.state().probeActive).toBe(true);
    expect(circuit.acquire()).toMatchObject({ allowed: false });
    probe.recordSuccess();
    expect(circuit.state().open).toBe(false);
  });
});

describe("Codex fallback classification", () => {
  it("falls back only for provider/auth/network failures", () => {
    expect(retryableCodexError({ status: 429 })).toBe(true);
    expect(retryableCodexError({ status: 503 })).toBe(true);
    expect(retryableCodexError({ status: 504 })).toBe(true);
    expect(retryableCodexError({ message: "OAuth refresh token failed" })).toBe(true);
    expect(retryableCodexError({ message: "network socket ECONNRESET" })).toBe(true);
    expect(retryableCodexError({ status: 409 })).toBe(false);
    expect(retryableCodexError({ status: 501 })).toBe(false);
    expect(retryableCodexError({ message: "context window maximum tokens exceeded" })).toBe(false);
    expect(retryableCodexError({ message: "content policy refusal" })).toBe(false);
    expect(retryableCodexError({ status: 500, message: "content policy refusal" })).toBe(false);
    expect(retryableCodexError({ status: 429, message: "context window maximum tokens exceeded" })).toBe(false);
    expect(retryableCodexError({ message: "invalid request" })).toBe(false);
    expect(retryableCodexError({ message: "AbortError: operation aborted" })).toBe(false);
  });

  it("parses reset and retry headers", () => {
    expect(resetAtFromHeaders({ "retry-after": "5" }, 1_000)).toBe(6_000);
    expect(resetAtFromHeaders({ "x-ratelimit-reset": "2m" }, 1_000)).toBe(121_000);
    expect(resetAtFromHeaders({ "x-ratelimit-reset": "2m" }, 1_000, 429)).toBe(121_000);
    expect(resetAtFromHeaders({ "x-ratelimit-reset": "4h" }, 1_000, 200)).toBeUndefined();
    expect(resetAtFromHeaders({ "x-ratelimit-reset": "4h" }, 1_000, 503)).toBeUndefined();
    expect(resetAtFromHeaders({ "retry-after": "60", "x-ratelimit-reset": "4h" }, 1_000, 503)).toBe(61_000);
  });
});
