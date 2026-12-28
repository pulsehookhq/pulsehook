/** Every Redis key namespace the gateway writes, in one place so two components can never collide on a prefix. */
export const RedisNamespace = {
  CircuitBreaker: "pulsehook:circuit",
  Concurrency: "pulsehook:concurrency",
  Idempotency: "pulsehook:idempotency",
  MfaChallenge: "pulsehook:mfa",
  OidcState: "pulsehook:oidc",
  PolicyCache: "pulsehook:policy",
  Quota: "pulsehook:quota",
  RateLimit: "pulsehook:ratelimit",
  Session: "pulsehook:session",
  SseTicket: "pulsehook:sse-ticket",
} as const;

/** Pub/sub channels (not keys). */
export const RedisChannel = {
  Control: "pulsehook:control",
  Realtime: "pulsehook:realtime",
} as const;
