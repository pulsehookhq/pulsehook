import { describe, expect, it } from "vitest";
import {
  classifyHttpStatus,
  isRetryable,
  computeBackoffMs,
  hasAttemptsRemaining,
  type BackoffConfig,
} from "./retry-policy";

describe("classifyHttpStatus", () => {
  it("classifies 408 as http_408 (retryable)", () => {
    expect(classifyHttpStatus(408)).toBe("http_408");
    expect(isRetryable(classifyHttpStatus(408))).toBe(true);
  });

  it("classifies 429 as http_429 (retryable)", () => {
    expect(classifyHttpStatus(429)).toBe("http_429");
    expect(isRetryable(classifyHttpStatus(429))).toBe(true);
  });

  it("classifies 5xx as http_5xx (retryable)", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(classifyHttpStatus(status)).toBe("http_5xx");
      expect(isRetryable(classifyHttpStatus(status))).toBe(true);
    }
  });

  it("classifies other 4xx as http_4xx (non-retryable)", () => {
    for (const status of [400, 401, 403, 404]) {
      expect(classifyHttpStatus(status)).toBe("http_4xx");
      expect(isRetryable(classifyHttpStatus(status))).toBe(false);
    }
  });
});

describe("isRetryable", () => {
  it("treats connection_reset, dns_transient, connect_timeout, request_timeout as retryable", () => {
    for (const cat of ["connection_reset", "dns_transient", "connect_timeout", "request_timeout"] as const) {
      expect(isRetryable(cat)).toBe(true);
    }
  });

  it("treats malformed_destination and ssrf_blocked as non-retryable", () => {
    expect(isRetryable("malformed_destination")).toBe(false);
    expect(isRetryable("ssrf_blocked")).toBe(false);
  });
});

describe("computeBackoffMs", () => {
  const config: BackoffConfig = { maxAttempts: 8, baseDelayMs: 1000, maxDelayMs: 300_000, jitterFactor: 0.2 };

  it("computes exponential growth with zero jitter deterministically", () => {
    const zeroRandom = () => 0;

    expect(computeBackoffMs(1, config, zeroRandom)).toBe(1000);
    expect(computeBackoffMs(2, config, zeroRandom)).toBe(2000);
    expect(computeBackoffMs(3, config, zeroRandom)).toBe(4000);
    expect(computeBackoffMs(4, config, zeroRandom)).toBe(8000);
  });

  it("caps at maxDelayMs before jitter", () => {
    const zeroRandom = () => 0;
    const result = computeBackoffMs(20, config, zeroRandom);

    expect(result).toBe(config.maxDelayMs);
  });

  it("adds bounded jitter on top of the capped delay", () => {
    const maxRandom = () => 1; // worst case jitter
    const result = computeBackoffMs(1, config, maxRandom);

    // 1000 base + up to 1000*0.2 jitter = 1200
    expect(result).toBe(1200);
  });

  it("jitter never makes delay smaller than the base exponential value", () => {
    for (let attempt = 1; attempt <= 10; attempt++) {
      const result = computeBackoffMs(attempt, config, () => 0.5);
      const exponential = Math.min(config.maxDelayMs, config.baseDelayMs * Math.pow(2, attempt - 1));

      expect(result).toBeGreaterThanOrEqual(exponential);
    }
  });

  it("throws for attempt < 1", () => {
    expect(() => computeBackoffMs(0, config)).toThrow(RangeError);
  });
});

describe("hasAttemptsRemaining", () => {
  const config: BackoffConfig = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 60_000, jitterFactor: 0.1 };

  it("returns true while below maxAttempts", () => {
    expect(hasAttemptsRemaining(1, config)).toBe(true);
    expect(hasAttemptsRemaining(2, config)).toBe(true);
  });

  it("returns false once maxAttempts reached", () => {
    expect(hasAttemptsRemaining(3, config)).toBe(false);
    expect(hasAttemptsRemaining(4, config)).toBe(false);
  });
});
