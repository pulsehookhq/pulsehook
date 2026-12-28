import IORedis, { type Redis, type RedisOptions } from "ioredis";

export type { Redis };

/**
 * Creates an ioredis connection with bounded reconnect backoff (spec §26:
 * "the application itself should retry infrastructure connections with
 * bounded backoff"). `maxRetriesPerRequest: null` is required by BullMQ for
 * blocking worker connections; for plain command connections
 * (idempotency, rate limiting, circuit breaker) a small retry budget plus a
 * command timeout makes a Redis outage surface as a prompt error to the
 * caller instead of a request that hangs — the caller then fails closed.
 */
export function createRedisConnection(url: string, opts: { forBullMq?: boolean; connectionName?: string } = {}): Redis {
  const options: RedisOptions = {
    connectionName: opts.connectionName,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
    ...(opts.forBullMq
      ? { maxRetriesPerRequest: null, enableReadyCheck: false }
      : { maxRetriesPerRequest: 2, commandTimeout: 2_000 }),
  };

  return new IORedis(url, options);
}
