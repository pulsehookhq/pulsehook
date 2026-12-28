import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { InfrastructureError } from "@pulsehook/core";
import { createRedisConnection, type Redis } from "./redis";
import { IdempotencyStore } from "./idempotency-store";
import { RedisRateLimiter } from "./rate-limiter";
import { RedisCircuitBreakerStore } from "./circuit-breaker-store";
import { DeliveryQueue, createDeliveryWorker } from "./delivery-queue";
import type { DeliveryJobData } from "./jobs";

/** Real Redis via Testcontainers — no mocks for Redis or BullMQ (spec §24.2). */
describe("Redis primitives (Testcontainers)", () => {
  let container: StartedRedisContainer;
  let redis: Redis;
  let url: string;
  const extraConnections: Redis[] = [];

  const conn = (forBullMq = false): Redis => {
    const c = createRedisConnection(url, { forBullMq });

    extraConnections.push(c);

    return c;
  };

  beforeAll(async () => {
    container = await new RedisContainer("redis:7-alpine").start();
    url = container.getConnectionUrl();
    redis = createRedisConnection(url);
  }, 120_000);

  afterAll(async () => {
    for (const c of extraConnections) c.disconnect();

    redis?.disconnect();
    await container?.stop();
  });

  describe("IdempotencyStore", () => {
    it("accepts the first request and flags the second as duplicate", async () => {
      const store = new IdempotencyStore(redis);

      expect((await store.acquire("t1", "k-first", 60)).status).toBe("acquired");
      expect((await store.acquire("t1", "k-first", 60)).status).toBe("duplicate");
    });

    it("namespaces keys per tenant", async () => {
      const store = new IdempotencyStore(redis);

      expect((await store.acquire("tenant-a", "shared", 60)).status).toBe("acquired");
      expect((await store.acquire("tenant-b", "shared", 60)).status).toBe("acquired");
    });

    it("lets exactly one of 50 concurrent duplicates win", async () => {
      const store = new IdempotencyStore(redis);

      const results = await Promise.all(
        Array.from({ length: 50 }, () => store.acquire("t-concurrent", "same-key", 60)),
      );

      expect(results.filter((r) => r.status === "acquired")).toHaveLength(1);
      expect(results.filter((r) => r.status === "duplicate")).toHaveLength(49);
    });

    it("allows reprocessing after the TTL expires", async () => {
      const store = new IdempotencyStore(redis);

      expect((await store.acquire("t-ttl", "expiring", 1)).status).toBe("acquired");
      await new Promise((r) => setTimeout(r, 1_500));
      expect((await store.acquire("t-ttl", "expiring", 1)).status).toBe("acquired");
    });

    it("reports the stored event id for a duplicate once attached", async () => {
      const store = new IdempotencyStore(redis);

      await store.acquire("t-attach", "k", 60);
      await store.attachEventId("t-attach", "k", "evt_42", 60);
      const dup = await store.acquire("t-attach", "k", 60);

      expect(dup).toEqual({ status: "duplicate", existingValue: "evt_42" });
    });

    it("release() frees a key so a retried ingestion is not wrongly rejected", async () => {
      const store = new IdempotencyStore(redis);

      await store.acquire("t-rel", "k", 60);
      await store.release("t-rel", "k");
      expect((await store.acquire("t-rel", "k", 60)).status).toBe("acquired");
    });

    it("fails closed with InfrastructureError when Redis is unreachable", async () => {
      const dead = createRedisConnection("redis://127.0.0.1:1");

      dead.on("error", () => undefined);
      const store = new IdempotencyStore(dead);

      await expect(store.acquire("t", "k", 60)).rejects.toBeInstanceOf(InfrastructureError);
      dead.disconnect();
    });
  });

  describe("RedisRateLimiter", () => {
    it("allows up to capacity then denies with a retry-after hint", async () => {
      const limiter = new RedisRateLimiter(redis);
      const cfg = { capacity: 3, refillPerSec: 1 };
      const decisions = [];

      for (let i = 0; i < 4; i++) decisions.push(await limiter.consume("ingest", "tenant-rl", cfg));

      expect(decisions.slice(0, 3).every((d) => d.allowed)).toBe(true);
      expect(decisions[3]!.allowed).toBe(false);
      expect(decisions[3]!.retryAfterMs).toBeGreaterThan(0);
    });

    it("refills over time", async () => {
      const limiter = new RedisRateLimiter(redis);
      const cfg = { capacity: 1, refillPerSec: 5 };

      expect((await limiter.consume("delivery", "target-refill", cfg)).allowed).toBe(true);
      expect((await limiter.consume("delivery", "target-refill", cfg)).allowed).toBe(false);
      await new Promise((r) => setTimeout(r, 300));
      expect((await limiter.consume("delivery", "target-refill", cfg)).allowed).toBe(true);
    });

    it("is atomic under concurrency: never grants more than capacity", async () => {
      const limiter = new RedisRateLimiter(redis);
      const cfg = { capacity: 10, refillPerSec: 0.001 };

      const decisions = await Promise.all(
        Array.from({ length: 40 }, () => limiter.consume("ingest", "tenant-burst", cfg)),
      );

      expect(decisions.filter((d) => d.allowed)).toHaveLength(10);
    });

    it("keeps ingest and delivery scopes independent", async () => {
      const limiter = new RedisRateLimiter(redis);
      const cfg = { capacity: 1, refillPerSec: 0.001 };

      expect((await limiter.consume("ingest", "same-id", cfg)).allowed).toBe(true);
      expect((await limiter.consume("delivery", "same-id", cfg)).allowed).toBe(true);
    });

    it("fails open (degraded) when Redis is unreachable", async () => {
      const dead = createRedisConnection("redis://127.0.0.1:1");

      dead.on("error", () => undefined);
      const limiter = new RedisRateLimiter(dead);
      const decision = await limiter.consume("ingest", "x", { capacity: 1, refillPerSec: 1 });

      expect(decision).toMatchObject({ allowed: true, degraded: true });
      dead.disconnect();
    });
  });

  describe("RedisCircuitBreakerStore", () => {
    const cbConfig = { failureThreshold: 3, openDurationMs: 200, halfOpenMaxProbes: 1 };
    // For tests that assert the breaker is still open: a 200 ms cooldown can pass on a loaded machine before the check.
    const staysOpen = { ...cbConfig, openDurationMs: 60_000 };

    it("opens after the threshold and reports the opening transition exactly once", async () => {
      const store = new RedisCircuitBreakerStore(redis, staysOpen);
      const t1 = await store.recordFailure("target-open");
      const t2 = await store.recordFailure("target-open");
      const t3 = await store.recordFailure("target-open");

      expect([t1.opened, t2.opened, t3.opened]).toEqual([false, false, true]);
      expect((await store.acquirePermission("target-open")).allowed).toBe(false);
    });

    it("state is shared across independent store instances (i.e. across workers)", async () => {
      const workerA = new RedisCircuitBreakerStore(redis, staysOpen);
      const workerB = new RedisCircuitBreakerStore(conn(), staysOpen);

      for (let i = 0; i < 3; i++) await workerA.recordFailure("target-shared");

      expect((await workerB.acquirePermission("target-shared")).allowed).toBe(false);
    });

    it("grants exactly one half-open probe across concurrent workers after cooldown", async () => {
      const store = new RedisCircuitBreakerStore(redis, cbConfig);

      for (let i = 0; i < 3; i++) await store.recordFailure("target-probe");

      await new Promise((r) => setTimeout(r, 250));

      const contenders = Array.from({ length: 10 }, () => new RedisCircuitBreakerStore(redis, cbConfig));
      const permissions = await Promise.all(contenders.map((s) => s.acquirePermission("target-probe")));

      expect(permissions.filter((p) => p.allowed)).toHaveLength(1);
      expect(permissions.find((p) => p.allowed)?.isProbe).toBe(true);
    });

    it("a successful probe closes the breaker", async () => {
      const store = new RedisCircuitBreakerStore(redis, cbConfig);

      for (let i = 0; i < 3; i++) await store.recordFailure("target-close");

      await new Promise((r) => setTimeout(r, 250));
      expect((await store.acquirePermission("target-close")).isProbe).toBe(true);
      const t = await store.recordSuccess("target-close");

      expect(t.current).toBe("closed");
      expect((await store.acquirePermission("target-close")).allowed).toBe(true);
    });

    it("a failed probe re-opens the breaker", async () => {
      const store = new RedisCircuitBreakerStore(redis, cbConfig);

      for (let i = 0; i < 3; i++) await store.recordFailure("target-reopen");

      await new Promise((r) => setTimeout(r, 250));
      await store.acquirePermission("target-reopen");
      const t = await store.recordFailure("target-reopen");

      expect(t.current).toBe("open");
      expect(t.opened).toBe(true);
    });
  });

  describe("DeliveryQueue + worker (real BullMQ)", () => {
    const retry = { maxAttempts: 3, baseDelayMs: 50, maxDelayMs: 200, jitterFactor: 0 };

    it("dedupes re-publication of the same outbox row via deterministic jobId", async () => {
      const queue = new DeliveryQueue(conn(true), retry);
      const data: DeliveryJobData = { eventId: "e1", targetId: "t1", outboxRecordId: "ob-dedupe", origin: "ingest" };
      const a = await queue.enqueueDelivery(data);
      const b = await queue.enqueueDelivery(data);

      expect(a.id).toBe(b.id);
      const counts = await queue.depth();

      expect(counts.waiting! + counts.delayed!).toBe(1);
      await queue.queue.obliterate({ force: true });
      await queue.close();
    });

    it("retries a throwing processor with custom backoff, then succeeds", async () => {
      const queue = new DeliveryQueue(conn(true), retry);
      const seenAttempts: number[] = [];

      const done = new Promise<void>((resolve) => {
        const worker = createDeliveryWorker(
          async (job) => {
            seenAttempts.push(job.attemptsMade);

            if (job.attemptsMade < 2) throw new Error("transient");

            return "ok";
          },
          { connection: conn(true), concurrency: 1, retry, lockDurationMs: 30_000 },
        );

        worker.on("completed", async () => {
          await worker.close();
          resolve();
        });
      });

      await queue.enqueueDelivery({ eventId: "e2", targetId: "t2", outboxRecordId: "ob-retry", origin: "ingest" });
      await done;
      expect(seenAttempts).toEqual([0, 1, 2]);
      await queue.queue.obliterate({ force: true });
      await queue.close();
    });
  });
});
