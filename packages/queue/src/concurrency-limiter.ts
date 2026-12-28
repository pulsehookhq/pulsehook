import type { Redis } from "./redis";
import { RedisNamespace } from "./redis-keys";

/**
 * Lease-based distributed semaphore. Members are lease ids scored by their
 * expiry (Redis server time), so a worker that dies holding a slot releases
 * it when its lease expires instead of leaking it forever.
 */
const ACQUIRE_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local limit = tonumber(ARGV[2])
local lease = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then
  redis.call('ZADD', KEYS[1], now + lease, ARGV[1])
  redis.call('PEXPIRE', KEYS[1], lease)
  return {1, redis.call('ZCARD', KEYS[1])}
end
local n = redis.call('ZCARD', KEYS[1])
if n >= limit then return {0, n} end
redis.call('ZADD', KEYS[1], now + lease, ARGV[1])
redis.call('PEXPIRE', KEYS[1], lease)
return {1, n + 1}
`;

export interface ConcurrencyDecision {
  allowed: boolean;
  inFlight: number;
  degraded: boolean;
}

/**
 * Concurrency limits (ADR-022: "concurrency is not a rate"): at most N
 * deliveries of one organization in flight across every worker. Fails open
 * when Redis is down, like the rate limiter; the worker cannot receive jobs
 * without Redis anyway.
 */
export class ConcurrencyLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly namespace = RedisNamespace.Concurrency,
  ) {}

  private key(scope: string, id: string): string {
    return `${this.namespace}:${scope}:${id}`;
  }

  async acquire(
    scope: string,
    id: string,
    leaseId: string,
    limit: number,
    leaseMs: number,
  ): Promise<ConcurrencyDecision> {
    try {
      const [ok, n] = (await this.redis.eval(
        ACQUIRE_LUA,
        1,
        this.key(scope, id),
        leaseId,
        limit,
        Math.round(leaseMs),
      )) as [number, number];

      return { allowed: ok === 1, inFlight: n, degraded: false };
    } catch {
      return { allowed: true, inFlight: 0, degraded: true };
    }
  }

  /**
   * Keeps a granted lease alive while its holder is still working: re-acquiring an id that holds a slot extends it,
   * so a long delivery never loses its slot to the expiry meant for crashed workers. Returns the function that stops.
   */
  keepAlive(scope: string, id: string, leaseId: string, limit: number, leaseMs: number): () => void {
    const timer = setInterval(
      () => void this.acquire(scope, id, leaseId, limit, leaseMs),
      Math.max(1, Math.floor(leaseMs / 3)),
    );

    timer.unref();

    return () => clearInterval(timer);
  }

  async release(scope: string, id: string, leaseId: string): Promise<void> {
    try {
      await this.redis.zrem(this.key(scope, id), leaseId);
    } catch {
      // the lease expires on its own
    }
  }
}
