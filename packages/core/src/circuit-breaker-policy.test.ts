import { describe, expect, it } from "vitest";
import {
  initialCircuitBreakerSnapshot,
  canAttempt,
  onSuccess,
  onFailure,
  beginHalfOpenProbe,
  acquire,
  type CircuitBreakerConfig,
} from "./circuit-breaker-policy";

const config: CircuitBreakerConfig = { failureThreshold: 3, openDurationMs: 10_000, halfOpenMaxProbes: 1 };

describe("circuit breaker policy", () => {
  it("starts closed and permits attempts", () => {
    const snap = initialCircuitBreakerSnapshot();

    expect(snap.state).toBe("closed");
    expect(canAttempt(snap, config, 0)).toBe(true);
  });

  it("stays closed below the failure threshold", () => {
    let snap = initialCircuitBreakerSnapshot();

    snap = onFailure(snap, config, 0);
    snap = onFailure(snap, config, 0);
    expect(snap.state).toBe("closed");
    expect(canAttempt(snap, config, 0)).toBe(true);
  });

  it("opens once failureThreshold consecutive failures are reached", () => {
    let snap = initialCircuitBreakerSnapshot();

    for (let i = 0; i < config.failureThreshold; i++) {
      snap = onFailure(snap, config, 1000);
    }

    expect(snap.state).toBe("open");
    expect(snap.openedAt).toBe(1000);
  });

  it("blocks attempts while open and within cooldown", () => {
    let snap = initialCircuitBreakerSnapshot();

    for (let i = 0; i < config.failureThreshold; i++) snap = onFailure(snap, config, 1000);

    expect(canAttempt(snap, config, 1000 + config.openDurationMs - 1)).toBe(false);
  });

  it("permits a probe once cooldown has elapsed", () => {
    let snap = initialCircuitBreakerSnapshot();

    for (let i = 0; i < config.failureThreshold; i++) snap = onFailure(snap, config, 1000);

    expect(canAttempt(snap, config, 1000 + config.openDurationMs)).toBe(true);
  });

  it("limits half-open probes to halfOpenMaxProbes", () => {
    let snap = initialCircuitBreakerSnapshot();

    for (let i = 0; i < config.failureThreshold; i++) snap = onFailure(snap, config, 1000);

    snap = beginHalfOpenProbe(snap);
    expect(snap.state).toBe("half_open");
    expect(canAttempt(snap, config, 1000 + config.openDurationMs)).toBe(false); // already 1 in flight, max is 1
  });

  it("a successful probe closes the breaker and resets failure count", () => {
    let snap = initialCircuitBreakerSnapshot();

    for (let i = 0; i < config.failureThreshold; i++) snap = onFailure(snap, config, 1000);

    snap = beginHalfOpenProbe(snap);
    snap = onSuccess(snap);
    expect(snap.state).toBe("closed");
    expect(snap.consecutiveFailures).toBe(0);
    expect(canAttempt(snap, config, 999_999)).toBe(true);
  });

  it("a failed half-open probe re-opens immediately", () => {
    let snap = initialCircuitBreakerSnapshot();

    for (let i = 0; i < config.failureThreshold; i++) snap = onFailure(snap, config, 1000);

    snap = beginHalfOpenProbe(snap);
    snap = onFailure(snap, config, 5000);
    expect(snap.state).toBe("open");
    expect(snap.openedAt).toBe(5000);
    expect(canAttempt(snap, config, 5000)).toBe(false);
  });
});

describe("acquire", () => {
  function openedAt(t: number) {
    let snap = initialCircuitBreakerSnapshot();

    for (let i = 0; i < config.failureThreshold; i++) snap = onFailure(snap, config, t);

    return snap;
  }

  it("allows without change while closed", () => {
    const d = acquire(initialCircuitBreakerSnapshot(), config, 0);

    expect(d).toMatchObject({ allowed: true, isProbe: false, changed: false });
  });

  it("denies while open within cooldown", () => {
    const d = acquire(openedAt(1000), config, 1000 + config.openDurationMs - 1);

    expect(d.allowed).toBe(false);
    expect(d.changed).toBe(false);
  });

  it("moves open -> half_open and grants exactly one probe after cooldown", () => {
    const now = 1000 + config.openDurationMs;
    const first = acquire(openedAt(1000), config, now);

    expect(first).toMatchObject({ allowed: true, isProbe: true, changed: true });
    expect(first.next.state).toBe("half_open");

    const second = acquire(first.next, config, now + 1);

    expect(second.allowed).toBe(false);
  });

  it("recovers from a stuck probe (worker crashed mid-probe) after 2x open duration", () => {
    const now = 1000 + config.openDurationMs;
    const probing = acquire(openedAt(1000), config, now).next;
    const later = acquire(probing, config, now + config.openDurationMs * 2);

    expect(later.allowed).toBe(true);
    expect(later.isProbe).toBe(true);
    expect(later.next.halfOpenProbesInFlight).toBe(1);
  });
});
