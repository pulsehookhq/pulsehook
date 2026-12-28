import { isPolicyFresh, type OrganizationPolicy, MS_PER_DAY } from "@pulsehook/core";
import type { Redis } from "./redis";
import { RedisNamespace } from "./redis-keys";

/**
 * Writes the policy only if nobody invalidated the organization (its
 * generation) or every organization (the epoch) since the loader read them.
 */
const SET_IF_GENERATION_LUA = `
local gen = redis.call('GET', KEYS[2]) or '0'
local epoch = redis.call('GET', KEYS[3]) or '0'
if gen ~= ARGV[1] or epoch ~= ARGV[4] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1
`;

/** The shared copy records the epoch it was compiled under; a copy from an older epoch is ignored. */
interface SharedEntry {
  epoch: string;
  policy: OrganizationPolicy;
}

const GENERATION_TTL_MS = 30 * MS_PER_DAY;

export interface PolicyCacheOptions {
  /** In-process lifetime of a policy; bounds staleness if an invalidation message is lost. */
  localTtlMs: number;
  /** In-process lifetime of "no such organization", so unknown ids don't hit the database on every request. */
  negativeTtlMs?: number;
  maxEntries?: number;
  namespace?: string;
  clock?: () => number;
  /** Called once per lookup with where it was answered (for a metric). */
  onLookup?: (result: "local_hit" | "redis_hit" | "load" | "coalesced") => void;
}

interface LocalEntry {
  policy: OrganizationPolicy | null;
  until: number;
}

export interface PolicyCacheStats {
  localHits: number;
  redisHits: number;
  loads: number;
}

/**
 * Two-level cache of compiled organization policies (ADR-018):
 * in-process map → Redis (`pulsehook:policy:<org>`) → loader (the control
 * plane's compiler, which reads the database). The hot path normally costs
 * one Map lookup.
 *
 * Invalidation bumps a per-organization generation in Redis and deletes the
 * shared copy; a load that started before the bump never writes its (stale)
 * result back, locally or to Redis. `invalidateAll()` (a change to limits
 * shared by many organizations) bumps a global epoch instead, which
 * retires every shared copy at once without scanning keys. A Redis outage
 * degrades to the loader, never to a failure.
 */
export class PolicyCache {
  private readonly local = new Map<string, LocalEntry>();
  private readonly localGeneration = new Map<string, number>();
  private localEpoch = 0;
  private readonly inflight = new Map<string, Promise<OrganizationPolicy | null>>();
  private readonly namespace: string;
  private readonly clock: () => number;
  readonly stats: PolicyCacheStats = { localHits: 0, redisHits: 0, loads: 0 };

  constructor(
    private readonly redis: Redis,
    private readonly loader: (organizationId: string) => Promise<OrganizationPolicy | null>,
    private readonly opts: PolicyCacheOptions,
  ) {
    this.namespace = opts.namespace ?? RedisNamespace.PolicyCache;
    this.clock = opts.clock ?? Date.now;
  }

  private key(orgId: string): string {
    return `${this.namespace}:${orgId}`;
  }

  private genKey(orgId: string): string {
    return `${this.namespace}-gen:${orgId}`;
  }

  private get epochKey(): string {
    return `${this.namespace}-epoch`;
  }

  async get(organizationId: string): Promise<OrganizationPolicy | null> {
    const now = this.clock();
    const hit = this.local.get(organizationId);

    if (hit && hit.until > now && (hit.policy === null || isPolicyFresh(hit.policy, new Date(now)))) {
      this.stats.localHits += 1;
      this.opts.onLookup?.("local_hit");

      return hit.policy;
    }

    const pending = this.inflight.get(organizationId);

    if (pending) {
      this.opts.onLookup?.("coalesced");

      return pending;
    }

    const load = this.fetch(organizationId).finally(() => this.inflight.delete(organizationId));

    this.inflight.set(organizationId, load);

    return load;
  }

  private async fetch(organizationId: string): Promise<OrganizationPolicy | null> {
    const localGen = this.localGeneration.get(organizationId) ?? 0;
    const localEpoch = this.localEpoch;
    let redisGen = "0";
    let redisEpoch = "0";
    let redisOk = true;

    try {
      const [raw, gen, epoch] = await this.redis.mget(
        this.key(organizationId),
        this.genKey(organizationId),
        this.epochKey,
      );

      redisGen = gen ?? "0";
      redisEpoch = epoch ?? "0";

      if (raw) {
        const cached = JSON.parse(raw) as SharedEntry;

        if (cached.epoch === redisEpoch && cached.policy && isPolicyFresh(cached.policy, new Date(this.clock()))) {
          this.stats.redisHits += 1;
          this.opts.onLookup?.("redis_hit");
          this.remember(organizationId, cached.policy, localGen, localEpoch);

          return cached.policy;
        }
      }
    } catch {
      redisOk = false;
    }

    this.stats.loads += 1;
    this.opts.onLookup?.("load");
    const policy = await this.loader(organizationId);

    if (policy && redisOk) {
      const ttl = Math.max(1_000, Date.parse(policy.expiresAt) - this.clock());

      try {
        const entry: SharedEntry = { epoch: redisEpoch, policy };

        await this.redis.eval(
          SET_IF_GENERATION_LUA,
          3,
          this.key(organizationId),
          this.genKey(organizationId),
          this.epochKey,
          redisGen,
          JSON.stringify(entry),
          Math.round(ttl),
          redisEpoch,
        );
      } catch {
        // the shared copy is an optimisation; the local one still helps
      }
    }

    this.remember(organizationId, policy, localGen, localEpoch);

    return policy;
  }

  private remember(
    organizationId: string,
    policy: OrganizationPolicy | null,
    generationAtStart: number,
    epochAtStart: number,
  ): void {
    // An invalidation that arrived while loading wins: don't cache the old result.
    if ((this.localGeneration.get(organizationId) ?? 0) !== generationAtStart || this.localEpoch !== epochAtStart)
      return;

    const now = this.clock();
    const ttl = policy === null ? (this.opts.negativeTtlMs ?? 5_000) : this.opts.localTtlMs;
    const until = policy === null ? now + ttl : Math.min(now + ttl, Date.parse(policy.expiresAt));

    if (this.local.size >= (this.opts.maxEntries ?? 10_000) && !this.local.has(organizationId)) {
      // Drop the oldest insertion; Map preserves insertion order.
      const oldest = this.local.keys().next().value;

      if (oldest !== undefined) this.local.delete(oldest);
    }

    this.local.set(organizationId, { policy, until });
  }

  /** Forget the in-process copy (called for control-bus messages from other processes). */
  evictLocal(organizationId: string): void {
    this.local.delete(organizationId);
    this.localGeneration.set(organizationId, (this.localGeneration.get(organizationId) ?? 0) + 1);
  }

  /** Invalidate everywhere this process can reach: the shared Redis copy and the local one. Callers also publish on the ControlBus. */
  async invalidate(organizationId: string): Promise<void> {
    this.evictLocal(organizationId);

    try {
      await this.redis
        .multi()
        .incr(this.genKey(organizationId))
        .pexpire(this.genKey(organizationId), GENERATION_TTL_MS)
        .del(this.key(organizationId))
        .exec();
    } catch {
      // Redis down: the shared copy expires on its own TTL (≤ period/grace boundaries).
    }
  }

  /** Forget every in-process copy, including loads in flight (a control-bus message for all organizations). */
  clearLocal(): void {
    this.local.clear();
    this.localEpoch += 1;
  }

  /** Retire every organization's policy: bump the shared epoch, then drop the local copies. Callers also publish. */
  async invalidateAll(): Promise<void> {
    this.clearLocal();

    try {
      await this.redis.incr(this.epochKey);
    } catch {
      // Redis down: shared copies expire on their own TTL
    }
  }
}
