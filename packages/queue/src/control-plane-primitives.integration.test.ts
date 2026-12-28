import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import type { OrganizationPolicy } from "@pulsehook/core";
import { createRedisConnection, type Redis } from "./redis";
import { PolicyCache } from "./policy-cache";
import { QuotaCounter } from "./quota-counter";
import { ConcurrencyLimiter } from "./concurrency-limiter";
import { ControlBus, type ControlEvent } from "./control-bus";
import { RedisSessionStore } from "./session-store";
import { MfaChallengeStore } from "./mfa-challenge-store";
import { OidcStateStore } from "./oidc-state-store";
import { EditionJobScheduler, createEditionJobWorker } from "./edition-jobs";

function policy(orgId: string, revision: string, expiresInMs = 60_000): OrganizationPolicy {
  const now = Date.now();

  return {
    version: 2,
    organizationId: orgId,
    organizationStatus: "active",
    ingest: { allowed: true, reason: null, response: null },
    delivery: { allowed: true, reason: null },
    payloadMaxBytes: 1024,
    ingestRate: null,
    deliveryRate: null,
    deliveryConcurrency: null,
    limits: { "targets.max": null, "sources.max": null, "projects.max": null, "environments.max": null },
    features: { "replay.enabled": true },
    extension: { revision },
    compiledAt: new Date(now).toISOString(),
    expiresAt: new Date(now + expiresInMs).toISOString(),
  };
}

/** The marker a test loader compiled into a policy, to tell compilations apart. */
const revisionOf = (p: OrganizationPolicy | null | undefined) => p?.extension?.["revision"];

/** Real Redis via Testcontainers, like the other queue primitives. */
describe("control-plane Redis primitives (Testcontainers)", () => {
  let container: StartedRedisContainer;
  let url: string;
  let redis: Redis;
  const extra: Redis[] = [];

  const conn = (forBullMq = false) => {
    const c = createRedisConnection(url, { forBullMq });

    extra.push(c);

    return c;
  };

  beforeAll(async () => {
    container = await new RedisContainer("redis:7-alpine").start();
    url = container.getConnectionUrl();
    redis = createRedisConnection(url);
  }, 120_000);

  afterAll(async () => {
    for (const c of extra) c.disconnect();

    redis?.disconnect();
    await container?.stop();
  });

  describe("PolicyCache", () => {
    it("serves repeated reads from memory and shares compiled policies through Redis", async () => {
      let loads = 0;

      const loader = async (id: string) => {
        loads += 1;

        return policy(id, "r1");
      };

      const a = new PolicyCache(redis, loader, { localTtlMs: 30_000 });
      const b = new PolicyCache(conn(), loader, { localTtlMs: 30_000 });

      await a.get("org-share");
      await a.get("org-share");
      expect(a.stats).toMatchObject({ localHits: 1, loads: 1 });
      expect(revisionOf(await b.get("org-share"))).toBe("r1");
      expect(b.stats.redisHits).toBe(1);
      expect(loads).toBe(1);
    });

    it("single-flights concurrent misses", async () => {
      let loads = 0;

      const cache = new PolicyCache(
        redis,
        async (id) => {
          loads += 1;
          await new Promise((r) => setTimeout(r, 50));

          return policy(id, "r2");
        },
        { localTtlMs: 30_000 },
      );

      await Promise.all(Array.from({ length: 20 }, () => cache.get("org-flight")));
      expect(loads).toBe(1);
    });

    it("invalidation takes effect immediately and a load racing it never writes back stale data", async () => {
      let revision = "r1";
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      let loading: () => void = () => undefined;
      const loaderStarted = new Promise<void>((r) => (loading = r));
      let slow = false;

      const cache = new PolicyCache(
        redis,
        async (id) => {
          const snapshot = revision;

          if (slow) {
            loading();
            await gate;
          }

          return policy(id, snapshot);
        },
        { localTtlMs: 30_000 },
      );

      expect(revisionOf(await cache.get("org-race"))).toBe("r1");

      // A load starts with the old state, the control plane changes the limits
      // and invalidates while the load is still running. The change waits for
      // the loader to have read the old state, not for a fixed delay.
      await cache.invalidate("org-race");
      slow = true;
      const racing = cache.get("org-race");

      await loaderStarted;
      revision = "r3";
      await cache.invalidate("org-race");
      release();
      expect(revisionOf(await racing)).toBe("r1");
      slow = false;
      expect(revisionOf(await cache.get("org-race"))).toBe("r3");
      expect(JSON.parse((await redis.get("pulsehook:policy:org-race"))!).policy.extension.revision).toBe("r3");
    });

    it("invalidateAll retires every organization's shared and local copies (a change to shared limits)", async () => {
      let revision = "r1";
      const loader = async (id: string) => policy(id, revision);
      const a = new PolicyCache(redis, loader, { localTtlMs: 30_000 });
      const b = new PolicyCache(conn(), loader, { localTtlMs: 30_000 });

      await a.get("org-all-1");
      await a.get("org-all-2");
      expect(revisionOf(await b.get("org-all-1"))).toBe("r1");

      revision = "r3";
      await a.invalidateAll();
      // `a` recompiles; a fresh process (no local copy) must not read the old shared copy either.
      expect(revisionOf(await a.get("org-all-2"))).toBe("r3");
      const c = new PolicyCache(conn(), loader, { localTtlMs: 30_000 });

      expect(revisionOf(await c.get("org-all-1"))).toBe("r3");
      // `b` still holds its local copy until the control-bus message clears it.
      expect(revisionOf(await b.get("org-all-1"))).toBe("r1");
      b.clearLocal();
      expect(revisionOf(await b.get("org-all-1"))).toBe("r3");
    });

    it("a load racing invalidateAll never caches its stale result", async () => {
      let revision = "r1";
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      let loading: () => void = () => undefined;
      const loaderStarted = new Promise<void>((r) => (loading = r));

      const cache = new PolicyCache(
        redis,
        async (id) => {
          const snapshot = revision;

          loading();
          await gate;

          return policy(id, snapshot);
        },
        { localTtlMs: 30_000 },
      );

      const racing = cache.get("org-epoch-race");

      await loaderStarted;
      revision = "r3";
      await cache.invalidateAll();
      release();
      expect(revisionOf(await racing)).toBe("r1");
      expect(await redis.get("pulsehook:policy:org-epoch-race")).toBeNull();
      expect(revisionOf(await cache.get("org-epoch-race"))).toBe("r3");
    });

    it("caches unknown organizations briefly and recompiles expired policies", async () => {
      let now = Date.now();
      let loads = 0;

      const cache = new PolicyCache(
        conn(),
        async (id) => {
          loads += 1;

          return id === "missing" ? null : policy(id, "r1", 1_000);
        },
        { localTtlMs: 60_000, negativeTtlMs: 5_000, clock: () => now },
      );

      expect(await cache.get("missing")).toBeNull();
      expect(await cache.get("missing")).toBeNull();
      expect(loads).toBe(1);
      await cache.get("short-lived");
      now += 2_000;
      await cache.get("short-lived");
      expect(loads).toBe(3);
    });
  });

  describe("ControlBus", () => {
    it("delivers invalidations to other processes", async () => {
      const received: ControlEvent[] = [];
      const unsubscribe = await ControlBus.subscribe(conn(), (e) => received.push(e));

      await new ControlBus(redis).publish({ type: "organization.suspended", organizationId: "org-bus" });

      for (let i = 0; i < 50 && received.length === 0; i++) await new Promise((r) => setTimeout(r, 20));

      await unsubscribe();

      expect(received).toEqual([
        expect.objectContaining({ type: "organization.suspended", organizationId: "org-bus" }),
      ]);
    });
  });

  describe("QuotaCounter", () => {
    it("seeds from the ledger once, then enforces a hard cap atomically under concurrency", async () => {
      const q = new QuotaCounter(redis);
      let seeds = 0;

      const seed = async () => {
        seeds += 1;

        return 90;
      };

      const results = await Promise.all(
        Array.from({ length: 30 }, () =>
          q.reserve({
            organizationId: "o1",
            periodId: "p1",
            meter: "events.ingested",
            quantity: 1,
            cap: 100,
            seed,
            ttlMs: 60_000,
          }),
        ),
      );

      expect(results.filter((r) => r.allowed)).toHaveLength(10);
      expect(await q.peek("o1", "p1", "events.ingested")).toBe(100);
      expect(seeds).toBeGreaterThanOrEqual(1);
      await q.release("o1", "p1", "events.ingested", 1);
      expect(await q.peek("o1", "p1", "events.ingested")).toBe(99);
    });

    it("never rejects without a cap (soft or unlimited) and reports before/after for warnings", async () => {
      const q = new QuotaCounter(redis);

      const r = await q.reserve({
        organizationId: "o2",
        periodId: "p1",
        meter: "events.ingested",
        quantity: 5,
        cap: null,
        seed: async () => 1_000,
        ttlMs: 60_000,
      });

      expect(r).toEqual({ allowed: true, before: 1_000, after: 1_005, degraded: false });
    });

    it("fails open (degraded) when Redis is unreachable", async () => {
      const dead = createRedisConnection("redis://127.0.0.1:1");

      dead.on("error", () => undefined);
      const q = new QuotaCounter(dead);

      const r = await q.reserve({
        organizationId: "o3",
        periodId: "p1",
        meter: "events.ingested",
        quantity: 1,
        cap: 1,
        seed: async () => 0,
        ttlMs: 60_000,
      });

      dead.disconnect();
      expect(r).toMatchObject({ allowed: true, degraded: true });
    });
  });

  describe("ConcurrencyLimiter", () => {
    it("admits at most N leases, frees on release, and reclaims expired leases", async () => {
      const lim = new ConcurrencyLimiter(redis);

      const got = await Promise.all(
        Array.from({ length: 5 }, (_, i) => lim.acquire("delivery", "org-c", `lease-${i}`, 2, 60_000)),
      );

      expect(got.filter((d) => d.allowed)).toHaveLength(2);
      const holder = got.findIndex((d) => d.allowed);

      await lim.release("delivery", "org-c", `lease-${holder}`);
      expect((await lim.acquire("delivery", "org-c", "lease-new", 2, 60_000)).allowed).toBe(true);

      // The lease must outlive two Redis round trips even on a loaded machine; a 100 ms lease sometimes
      // expired between the first acquire and the second when every integration suite ran at once.
      expect((await lim.acquire("delivery", "org-exp", "a", 1, 1_500)).allowed).toBe(true);
      expect((await lim.acquire("delivery", "org-exp", "b", 1, 1_500)).allowed).toBe(false);
      await new Promise((r) => setTimeout(r, 1_800));
      expect((await lim.acquire("delivery", "org-exp", "b", 1, 1_500)).allowed).toBe(true);
    });

    it("keeps a lease alive past its length while the holder works, and lets it expire once stopped", async () => {
      const lim = new ConcurrencyLimiter(redis);

      expect((await lim.acquire("delivery", "org-keep", "a", 1, 1_500)).allowed).toBe(true);
      const stop = lim.keepAlive("delivery", "org-keep", "a", 1, 1_500);

      await new Promise((r) => setTimeout(r, 3_500));
      expect((await lim.acquire("delivery", "org-keep", "b", 1, 1_500)).allowed).toBe(false);

      stop();
      await new Promise((r) => setTimeout(r, 1_800));
      expect((await lim.acquire("delivery", "org-keep", "b", 1, 1_500)).allowed).toBe(true);
    });
  });

  describe("RedisSessionStore", () => {
    it("stores only a hash of the token and revokes sessions individually or per user", async () => {
      const store = new RedisSessionStore(redis);
      const s1 = await store.create("user-1", 60);
      const s2 = await store.create("user-1", 60);

      expect(s1.token.startsWith("phs_")).toBe(true);
      expect((await store.get(s1.token))?.userId).toBe("user-1");
      const keys = await redis.keys("pulsehook:session:*");

      expect(keys.some((k) => k.includes(s1.token))).toBe(false);
      await store.revoke(s1.token);
      expect(await store.get(s1.token)).toBeNull();
      await store.revokeAllForUser("user-1");
      expect(await store.get(s2.token)).toBeNull();
      expect(await store.get("phs_forged")).toBeNull();
    });
  });

  describe("MfaChallengeStore", () => {
    it("stores only a hash, burns the challenge after the attempt budget, and is consumed on success", async () => {
      const store = new MfaChallengeStore(redis);
      const c = await store.create("user-9", 60);

      expect(c.token.startsWith("phm_")).toBe(true);
      const keys = await redis.keys("pulsehook:mfa*");

      expect(keys.some((k) => k.includes(c.token))).toBe(false);

      expect(await store.attempt(c.token, 3, 60)).toBe("user-9");
      expect(await store.attempt(c.token, 3, 60)).toBe("user-9");
      expect(await store.attempt(c.token, 3, 60)).toBe("user-9");
      // The fourth attempt exceeds the budget of three and destroys the challenge.
      expect(await store.attempt(c.token, 3, 60)).toBeNull();
      expect(await store.attempt(c.token, 3, 60)).toBeNull();

      const d = await store.create("user-9", 60);

      await store.consume(d.token);
      expect(await store.attempt(d.token, 3, 60)).toBeNull();
      expect(await store.attempt("phm_forged", 3, 60)).toBeNull();
    });

    it("counts parallel guesses atomically", async () => {
      const store = new MfaChallengeStore(redis);
      const c = await store.create("user-10", 60);
      const results = await Promise.all(Array.from({ length: 12 }, () => store.attempt(c.token, 5, 60)));

      expect(results.filter((r) => r === "user-10")).toHaveLength(5);
    });
  });

  describe("OidcStateStore", () => {
    it("stores only a hash, and a state can be taken exactly once even in parallel", async () => {
      const store = new OidcStateStore(redis);
      const { state, record } = await store.create(60);

      expect(record.nonce).not.toBe(record.codeVerifier);
      const keys = await redis.keys("pulsehook:oidc*");

      expect(keys.some((k) => k.includes(state))).toBe(false);
      const results = await Promise.all(Array.from({ length: 8 }, () => store.take(state)));

      expect(results.filter((r) => r !== null)).toEqual([record]);
      expect(await store.take(state)).toBeNull();
      expect(await store.take("never-issued")).toBeNull();
    });

    it("expires", async () => {
      const store = new OidcStateStore(redis);
      const { state } = await store.create(1);

      await new Promise((r) => setTimeout(r, 1500));
      expect(await store.take(state)).toBeNull();
    });
  });

  describe("control-plane job scheduler", () => {
    it("runs scheduled maintenance jobs through the dedicated queue", async () => {
      const producer = conn(true);
      const consumer = conn(true);
      const scheduler = new EditionJobScheduler(producer);
      let aggregateRuns = 0;

      const worker = createEditionJobWorker(
        {
          ["usage.aggregate"]: async () => {
            aggregateRuns += 1;

            return 0;
          },
          ["reports.compact"]: async () => 0,
          ["retention.purge"]: async () => 0,
        },
        { connection: consumer },
      );

      await worker.waitUntilReady();
      await scheduler.ensure([{ name: "usage.aggregate", everyMs: 100 }]);

      for (let i = 0; i < 100 && aggregateRuns < 2; i++) await new Promise((r) => setTimeout(r, 50));

      await worker.close();
      await scheduler.close();
      expect(aggregateRuns).toBeGreaterThanOrEqual(2);
    });
  });
});
