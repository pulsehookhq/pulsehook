import type { Redis } from "./redis";
import { RedisNamespace } from "./redis-keys";

/**
 * Atomic reserve: add `qty` unless that would pass the cap; roll back if it
 * does. A missing key means "not seeded from the ledger yet" (-1), which the
 * caller resolves by seeding once and retrying.
 */
const RESERVE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {-1, 0} end
local qty = tonumber(ARGV[1])
local cap = tonumber(ARGV[2])
local v = redis.call('INCRBY', KEYS[1], qty)
if cap >= 0 and v > cap then
  redis.call('DECRBY', KEYS[1], qty)
  return {0, v - qty}
end
return {1, v}
`;

export interface QuotaReservation {
  allowed: boolean;
  /** Usage before and after this reservation (after = before when rejected). */
  before: number;
  after: number;
  /** Redis was unavailable: the reservation was allowed without counting (fail open, see class comment). */
  degraded: boolean;
}

/**
 * Fast quota counters for the ingest path (ADR-022). The ledger in the
 * database is the source of truth; this is a per-period running total that
 * lets a hard limit be enforced atomically without a database query per
 * webhook. It is seeded from the ledger the first time it is touched in a
 * period, expires after the period, and can be re-seeded by reconciliation.
 *
 * Redis outage: fail OPEN (degraded), like the rate limiter — ingestion is
 * already failing closed on the same outage through idempotency, and the
 * ledger still records every accepted event exactly.
 */
export class QuotaCounter {
  constructor(
    private readonly redis: Redis,
    private readonly namespace = RedisNamespace.Quota,
  ) {}

  key(organizationId: string, periodId: string, meter: string): string {
    return `${this.namespace}:${organizationId}:${periodId}:${meter}`;
  }

  async reserve(input: {
    organizationId: string;
    periodId: string;
    meter: string;
    quantity: number;
    /** Hard cap, or null for no cap (soft or unlimited). */
    cap: number | null;
    /** Exact period total from the ledger, used once to seed the counter. */
    seed: () => Promise<number>;
    ttlMs: number;
  }): Promise<QuotaReservation> {
    const key = this.key(input.organizationId, input.periodId, input.meter);

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const [status, value] = (await this.redis.eval(RESERVE_LUA, 1, key, input.quantity, input.cap ?? -1)) as [
          number,
          number,
        ];

        if (status === -1) {
          const seeded = await input.seed();

          await this.redis.set(key, String(seeded), "PX", Math.max(1_000, Math.round(input.ttlMs)), "NX");
          continue;
        }

        return status === 1
          ? { allowed: true, before: value - input.quantity, after: value, degraded: false }
          : { allowed: false, before: value, after: value, degraded: false };
      }

      return { allowed: true, before: 0, after: 0, degraded: true };
    } catch {
      return { allowed: true, before: 0, after: 0, degraded: true };
    }
  }

  /** Gives back a reservation whose event was not persisted (duplicate or failed write). */
  async release(organizationId: string, periodId: string, meter: string, quantity: number): Promise<void> {
    const key = this.key(organizationId, periodId, meter);

    try {
      await this.redis.eval(
        "if redis.call('EXISTS', KEYS[1]) == 1 then return redis.call('DECRBY', KEYS[1], ARGV[1]) end return 0",
        1,
        key,
        quantity,
      );
    } catch {
      // Over-counting until reconciliation or period end; never under-enforces.
    }
  }

  /** The current counter, or null when not seeded (or Redis is down). */
  async peek(organizationId: string, periodId: string, meter: string): Promise<number | null> {
    try {
      const raw = await this.redis.get(this.key(organizationId, periodId, meter));

      return raw === null ? null : Number(raw);
    } catch {
      return null;
    }
  }

  /** True the first time a threshold is crossed in a period (SET NX), so each warning is raised once per period. */
  async claimThreshold(
    organizationId: string,
    periodId: string,
    meter: string,
    percent: number,
    ttlMs: number,
  ): Promise<boolean> {
    try {
      const res = await this.redis.set(
        `${this.namespace}-warned:${organizationId}:${periodId}:${meter}:${percent}`,
        "1",
        "PX",
        Math.max(1_000, Math.round(ttlMs)),
        "NX",
      );

      return res === "OK";
    } catch {
      return false;
    }
  }

  /** Overwrites the counter with an exact ledger total (reconciliation). */
  async set(organizationId: string, periodId: string, meter: string, value: number, ttlMs: number): Promise<void> {
    await this.redis.set(
      this.key(organizationId, periodId, meter),
      String(value),
      "PX",
      Math.max(1_000, Math.round(ttlMs)),
    );
  }
}
