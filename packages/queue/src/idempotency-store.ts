import { createHash } from "node:crypto";
import { InfrastructureError } from "@pulsehook/core";
import type { Redis } from "./redis";
import { RedisNamespace } from "./redis-keys";

export type IdempotencyAcquireResult = { status: "acquired" } | { status: "duplicate"; existingValue: string | null };

/**
 * Redis-backed idempotency coordination (spec §7), equivalent to
 * `SET key value NX EX ttl` — a single atomic Redis command, so concurrent
 * requests with the same key race on Redis itself and exactly one wins.
 *
 * What this does NOT provide: end-to-end exactly-once delivery. It prevents
 * duplicate *ingestion* within the TTL window. Delivery downstream is
 * retried and therefore at-least-once (docs/architecture.md ADR-010/017).
 *
 * Failure mode: if Redis is unreachable, `acquire` throws
 * InfrastructureError and ingestion fails closed (HTTP 503) — the provider
 * retries later. It never silently skips deduplication. The Postgres/Mongo
 * unique index on (tenantId, idempotencyKey) is the durable backstop for
 * keys whose Redis entry has expired or been evicted.
 */
export class IdempotencyStore {
  constructor(
    private readonly redis: Redis,
    private readonly namespace = RedisNamespace.Idempotency,
  ) {}

  /**
   * Key includes the tenant plus a SHA-256 of the raw idempotency key, so
   * arbitrary provider-supplied key strings (unbounded length, any bytes)
   * can't blow up Redis key size or collide across tenants.
   */
  buildKey(tenantId: string, idempotencyKey: string): string {
    const hash = createHash("sha256").update(idempotencyKey, "utf8").digest("hex");

    return `${this.namespace}:${tenantId}:${hash}`;
  }

  async acquire(
    tenantId: string,
    idempotencyKey: string,
    ttlSeconds: number,
    value = "accepted",
  ): Promise<IdempotencyAcquireResult> {
    const key = this.buildKey(tenantId, idempotencyKey);
    let result: string | null;

    try {
      result = await this.redis.set(key, value, "EX", ttlSeconds, "NX");
    } catch (err) {
      throw new InfrastructureError("Idempotency store unavailable", { cause: (err as Error).message });
    }

    if (result === "OK") {
      return { status: "acquired" };
    }

    let existingValue: string | null = null;

    try {
      existingValue = await this.redis.get(key);
    } catch {
      // The duplicate decision is already made by the atomic SET; failing to
      // read back the stored value only loses diagnostic detail.
    }

    return { status: "duplicate", existingValue };
  }

  /** Records the event id against an acquired key so duplicates can report which event they collided with. */
  async attachEventId(tenantId: string, idempotencyKey: string, eventId: string, ttlSeconds: number): Promise<void> {
    const key = this.buildKey(tenantId, idempotencyKey);

    try {
      await this.redis.set(key, eventId, "EX", ttlSeconds, "XX");
    } catch (err) {
      throw new InfrastructureError("Idempotency store unavailable", { cause: (err as Error).message });
    }
  }

  /**
   * Releases a key whose ingestion failed before the event was durably
   * persisted, so the provider's retry is not wrongly rejected as a
   * duplicate for the rest of the TTL.
   */
  async release(tenantId: string, idempotencyKey: string): Promise<void> {
    try {
      await this.redis.del(this.buildKey(tenantId, idempotencyKey));
    } catch {
      // Best effort: if Redis is down the key will expire via its TTL, and
      // the DB unique index still decides the truth on the retry.
    }
  }
}
