import {
  acquire,
  initialCircuitBreakerSnapshot,
  onFailure,
  onSuccess,
  InfrastructureError,
  type CircuitBreakerConfig,
  type CircuitBreakerSnapshot,
  CircuitBreakerState,
  MS_PER_DAY,
} from "@pulsehook/core";
import type { Redis } from "./redis";
import { RedisNamespace } from "./redis-keys";

/**
 * Compare-and-swap on a per-target version counter. The state machine
 * itself lives in @pulsehook/core (pure, unit-tested); Redis only provides
 * an atomic "write this snapshot iff nobody else wrote since I read" so
 * horizontally-scaled workers share one authoritative breaker per target
 * (spec §14: "avoid process-local state as the only source of truth").
 */
const CAS_LUA = `
local current = tonumber(redis.call('HGET', KEYS[1], 'version') or '0')
if current ~= tonumber(ARGV[1]) then
  return 0
end
redis.call('HSET', KEYS[1], 'version', current + 1, 'snapshot', ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1
`;

const MAX_CAS_ATTEMPTS = 8;
const KEY_TTL_MS = 7 * MS_PER_DAY;
/** Backoff between CAS retries: doubles per attempt, capped, plus full jitter so contenders don't retry in lockstep. */
const CAS_BACKOFF_BASE_MS = 2;
const CAS_BACKOFF_CAP_MS = 20;

function casBackoffMs(attempt: number, random: () => number): number {
  const cap = Math.min(CAS_BACKOFF_CAP_MS, CAS_BACKOFF_BASE_MS * 2 ** attempt);

  return Math.floor(random() * cap);
}

export interface CircuitPermission {
  allowed: boolean;
  isProbe: boolean;
  state: CircuitBreakerSnapshot["state"];
}

export interface CircuitTransition {
  previous: CircuitBreakerSnapshot["state"];
  current: CircuitBreakerSnapshot["state"];
  /** True exactly when this call moved the breaker into OPEN — used for the "circuit breaker opens" metric. */
  opened: boolean;
}

export class RedisCircuitBreakerStore {
  constructor(
    private readonly redis: Redis,
    private readonly config: CircuitBreakerConfig,
    private readonly namespace = RedisNamespace.CircuitBreaker,
    private readonly clock: () => number = Date.now,
    private readonly random: () => number = Math.random,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private key(targetId: string): string {
    return `${this.namespace}:${targetId}`;
  }

  async read(targetId: string): Promise<{ snapshot: CircuitBreakerSnapshot; version: number }> {
    const [version, raw] = await this.redis.hmget(this.key(targetId), "version", "snapshot");

    return {
      version: version ? Number.parseInt(version, 10) : 0,
      snapshot: raw ? (JSON.parse(raw) as CircuitBreakerSnapshot) : initialCircuitBreakerSnapshot(),
    };
  }

  private async casUpdate(
    targetId: string,
    compute: (current: CircuitBreakerSnapshot) => { next: CircuitBreakerSnapshot; write: boolean },
  ): Promise<{ before: CircuitBreakerSnapshot; after: CircuitBreakerSnapshot }> {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const { snapshot, version } = await this.read(targetId);
      const { next, write } = compute(snapshot);

      if (!write) {
        return { before: snapshot, after: snapshot };
      }

      const ok = await this.redis.eval(CAS_LUA, 1, this.key(targetId), version, JSON.stringify(next), KEY_TTL_MS);

      if (ok === 1) {
        return { before: snapshot, after: next };
      }

      if (attempt < MAX_CAS_ATTEMPTS - 1) await this.sleep(casBackoffMs(attempt, this.random));
    }

    throw new InfrastructureError(`Circuit breaker CAS contention for target ${targetId}`);
  }

  /** Call before each delivery attempt. Never replaces SSRF validation — the worker validates the destination regardless of breaker state. */
  async acquirePermission(targetId: string): Promise<CircuitPermission> {
    let decision: ReturnType<typeof acquire> | null = null;

    const { after } = await this.casUpdate(targetId, (current) => {
      decision = acquire(current, this.config, this.clock());

      return { next: decision.next, write: decision.changed };
    });

    const d = decision as ReturnType<typeof acquire> | null;

    return { allowed: d?.allowed ?? false, isProbe: d?.isProbe ?? false, state: after.state };
  }

  async recordSuccess(targetId: string): Promise<CircuitTransition> {
    const { before, after } = await this.casUpdate(targetId, (current) => ({
      next: onSuccess(current),
      write: current.state !== CircuitBreakerState.Closed || current.consecutiveFailures !== 0,
    }));

    return { previous: before.state, current: after.state, opened: false };
  }

  async recordFailure(targetId: string): Promise<CircuitTransition> {
    const { before, after } = await this.casUpdate(targetId, (current) => ({
      next: onFailure(current, this.config, this.clock()),
      write: true,
    }));

    return {
      previous: before.state,
      current: after.state,
      opened: before.state !== CircuitBreakerState.Open && after.state === CircuitBreakerState.Open,
    };
  }
}
