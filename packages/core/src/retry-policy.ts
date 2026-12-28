import { HttpStatusCode } from "./http-status";
/**
 * Centralized retry classification (spec §12: "Do not hardcode retryability
 * logic in random places"). Every place that decides whether to retry a
 * delivery failure — the worker's error handler, tests, docs — must go
 * through this module.
 */

export type FailureCategory =
  | "http_408"
  | "http_429"
  | "http_5xx"
  | "connection_reset"
  | "connection_refused"
  | "dns_transient"
  | "connect_timeout"
  | "request_timeout"
  | "http_4xx"
  | "malformed_destination"
  | "ssrf_blocked"
  | "unknown";

const RETRYABLE: ReadonlySet<FailureCategory> = new Set([
  "http_408",
  "http_429",
  "http_5xx",
  "connection_reset",
  "connection_refused",
  "dns_transient",
  "connect_timeout",
  "request_timeout",
]);

export function classifyHttpStatus(status: number): FailureCategory {
  if (status === HttpStatusCode.RequestTimeout) return "http_408";

  if (status === HttpStatusCode.TooManyRequests) return "http_429";

  if (status >= HttpStatusCode.InternalServerError && status <= 599) return "http_5xx";

  if (status >= HttpStatusCode.BadRequest && status <= 499) return "http_4xx";

  return "unknown";
}

export function isRetryable(category: FailureCategory): boolean {
  return RETRYABLE.has(category);
}

export interface BackoffConfig {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterFactor: number;
}

/**
 * delay = min(maxDelay, baseDelay * 2^(attempt-1)), then adds
 * uniform random jitter in [0, delay * jitterFactor] (spec §13).
 * `attempt` is 1-indexed (the attempt that just failed).
 * `random` is injectable for deterministic tests.
 */
export function computeBackoffMs(attempt: number, config: BackoffConfig, random: () => number = Math.random): number {
  if (attempt < 1) {
    throw new RangeError("attempt must be >= 1");
  }

  const exponential = config.baseDelayMs * Math.pow(2, attempt - 1);
  const capped = Math.min(config.maxDelayMs, exponential);
  const jitter = random() * capped * config.jitterFactor;

  return Math.round(capped + jitter);
}

export function hasAttemptsRemaining(attemptNumber: number, config: BackoffConfig): boolean {
  return attemptNumber < config.maxAttempts;
}
