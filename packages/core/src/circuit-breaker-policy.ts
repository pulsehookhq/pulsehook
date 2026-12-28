/**
 * Pure circuit-breaker state machine (spec §14). The Redis-backed store that
 * makes this authoritative across horizontally-scaled workers lives in
 * @pulsehook/queue; this module contains only the deterministic transition
 * logic so it can be unit tested without Redis.
 */

import { type ValueOf } from "./const-enum";

export const CircuitBreakerState = { Closed: "closed", Open: "open", HalfOpen: "half_open" } as const;

export type CircuitBreakerState = ValueOf<typeof CircuitBreakerState>;

export interface CircuitBreakerSnapshot {
  state: CircuitBreakerState;
  consecutiveFailures: number;
  openedAt: number | null; // epoch ms
  halfOpenProbesInFlight: number;
}

export interface CircuitBreakerConfig {
  failureThreshold: number;
  openDurationMs: number;
  halfOpenMaxProbes: number;
}

export function initialCircuitBreakerSnapshot(): CircuitBreakerSnapshot {
  return { state: CircuitBreakerState.Closed, consecutiveFailures: 0, openedAt: null, halfOpenProbesInFlight: 0 };
}

/** Decides whether a new delivery attempt may proceed given the current snapshot. SSRF validation always still runs regardless (spec §14: "must never bypass SSRF validation"). */
export function canAttempt(snapshot: CircuitBreakerSnapshot, config: CircuitBreakerConfig, now: number): boolean {
  if (snapshot.state === CircuitBreakerState.Closed) return true;

  if (snapshot.state === CircuitBreakerState.Open) {
    return snapshot.openedAt !== null && now - snapshot.openedAt >= config.openDurationMs;
  }

  // half_open: allow up to halfOpenMaxProbes concurrent probes
  return snapshot.halfOpenProbesInFlight < config.halfOpenMaxProbes;
}

export function onSuccess(_snapshot: CircuitBreakerSnapshot): CircuitBreakerSnapshot {
  return { state: CircuitBreakerState.Closed, consecutiveFailures: 0, openedAt: null, halfOpenProbesInFlight: 0 };
}

export function onFailure(
  snapshot: CircuitBreakerSnapshot,
  config: CircuitBreakerConfig,
  now: number,
): CircuitBreakerSnapshot {
  if (snapshot.state === CircuitBreakerState.HalfOpen) {
    // probe failed: re-open immediately
    return {
      state: CircuitBreakerState.Open,
      consecutiveFailures: snapshot.consecutiveFailures + 1,
      openedAt: now,
      halfOpenProbesInFlight: 0,
    };
  }

  const consecutiveFailures = snapshot.consecutiveFailures + 1;

  if (consecutiveFailures >= config.failureThreshold) {
    return { state: CircuitBreakerState.Open, consecutiveFailures, openedAt: now, halfOpenProbesInFlight: 0 };
  }

  return { ...snapshot, consecutiveFailures };
}

/** Transitions an OPEN breaker whose cooldown has elapsed into HALF_OPEN and reserves one probe slot. Call this instead of canAttempt+onSuccess when actually dispatching a half-open probe. */
export function beginHalfOpenProbe(snapshot: CircuitBreakerSnapshot): CircuitBreakerSnapshot {
  return {
    ...snapshot,
    state: CircuitBreakerState.HalfOpen,
    halfOpenProbesInFlight: snapshot.halfOpenProbesInFlight + 1,
  };
}

export interface AcquireDecision {
  allowed: boolean;
  isProbe: boolean;
  /** The snapshot to persist; identical to the input when nothing changed. */
  next: CircuitBreakerSnapshot;
  changed: boolean;
}

/**
 * Single entry point a worker calls before attempting a delivery. Combines
 * `canAttempt` and `beginHalfOpenProbe` into one decision so the Redis store
 * can apply it atomically with compare-and-swap.
 *
 * Stale-probe recovery: a probe slot is reserved when a half-open probe is
 * dispatched and released by onSuccess/onFailure. If the worker running the
 * probe crashes, the slot would otherwise stay reserved forever and the
 * breaker would never close. Once a half-open breaker has been half-open for
 * longer than 2x the open duration, its in-flight probes are treated as lost
 * and a new probe is permitted.
 */
export function acquire(snapshot: CircuitBreakerSnapshot, config: CircuitBreakerConfig, now: number): AcquireDecision {
  if (snapshot.state === CircuitBreakerState.Closed) {
    return { allowed: true, isProbe: false, next: snapshot, changed: false };
  }

  if (snapshot.state === CircuitBreakerState.Open) {
    if (!canAttempt(snapshot, config, now)) {
      return { allowed: false, isProbe: false, next: snapshot, changed: false };
    }

    const next = { ...beginHalfOpenProbe({ ...snapshot, halfOpenProbesInFlight: 0 }), openedAt: now };

    return { allowed: true, isProbe: true, next, changed: true };
  }

  const probesAreStale = snapshot.openedAt !== null && now - snapshot.openedAt >= config.openDurationMs * 2;
  const effective = probesAreStale ? { ...snapshot, halfOpenProbesInFlight: 0, openedAt: now } : snapshot;

  if (!canAttempt(effective, config, now)) {
    return { allowed: false, isProbe: false, next: snapshot, changed: false };
  }

  return { allowed: true, isProbe: true, next: beginHalfOpenProbe(effective), changed: true };
}
