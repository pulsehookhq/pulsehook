import type { Redis } from "./redis";
import { RedisNamespace } from "./redis-keys";

/**
 * Atomic token bucket. Runs entirely inside Redis so concurrent API/worker
 * instances share one bucket per key without read-modify-write races.
 * Uses Redis server TIME rather than a client-supplied timestamp so clock
 * skew between instances cannot mint extra tokens. Tokens are returned as a
 * string because Redis truncates Lua numbers to integers on the way out.
 */
const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_per_sec = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil or ts == nil then
  tokens = capacity
  ts = now
end

local elapsed = math.max(0, now - ts)
tokens = math.min(capacity, tokens + (elapsed / 1000) * refill_per_sec)

local allowed = 0
local retry_after_ms = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retry_after_ms = math.ceil(((cost - tokens) / refill_per_sec) * 1000)
end

redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', key, math.ceil((capacity / refill_per_sec) * 1000) + 1000)
return { allowed, retry_after_ms, tostring(tokens) }
`;

export interface TokenBucketConfig {
  /** Maximum burst size. */
  capacity: number;
  /** Sustained rate: tokens added per second. */
  refillPerSec: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterMs: number;
  remaining: number;
  /** True when Redis was unavailable and the limiter failed open. Callers should record a metric. */
  degraded: boolean;
}

/**
 * Two distinct concerns share this primitive with separate key scopes
 * (spec §15 — rate limiting is not idempotency):
 *   - ingestion:  pulsehook:ratelimit:ingest:{tenantId}
 *   - delivery:   pulsehook:ratelimit:delivery:{targetId}
 *
 * Redis outage semantics: FAIL OPEN, reported via `degraded: true`.
 * Rationale: in both call sites Redis is already a hard dependency on the
 * same request path (ingestion's idempotency check fails closed; the
 * delivery worker cannot receive jobs without Redis), so failing closed here
 * would add no protection while turning a transient blip in the limiter into
 * a total outage. See docs/security.md "Rate limiting".
 */
export class RedisRateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly namespace = RedisNamespace.RateLimit,
  ) {}

  async consume(scope: string, key: string, config: TokenBucketConfig, cost = 1): Promise<RateLimitDecision> {
    const redisKey = `${this.namespace}:${scope}:${key}`;

    try {
      const raw = (await this.redis.eval(
        TOKEN_BUCKET_LUA,
        1,
        redisKey,
        config.capacity,
        config.refillPerSec,
        cost,
      )) as [number, number, string];

      return {
        allowed: raw[0] === 1,
        retryAfterMs: raw[1],
        remaining: Math.floor(Number.parseFloat(raw[2])),
        degraded: false,
      };
    } catch {
      return { allowed: true, retryAfterMs: 0, remaining: 0, degraded: true };
    }
  }
}
