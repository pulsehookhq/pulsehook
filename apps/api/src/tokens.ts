export const APP_CONFIG = Symbol("APP_CONFIG");

export const LOGGER = Symbol("LOGGER");

export const METRICS = Symbol("METRICS");

export const REDIS = Symbol("REDIS");

export const REDIS_BULLMQ = Symbol("REDIS_BULLMQ");

export const REDIS_SUBSCRIBER = Symbol("REDIS_SUBSCRIBER");

export const IDEMPOTENCY_STORE = Symbol("IDEMPOTENCY_STORE");

export const RATE_LIMITER = Symbol("RATE_LIMITER");

export const DELIVERY_QUEUE = Symbol("DELIVERY_QUEUE");

export const OUTBOX_PUBLISHER = Symbol("OUTBOX_PUBLISHER");

export const REALTIME_BUS = Symbol("REALTIME_BUS");

export const ENCRYPTION = Symbol("ENCRYPTION");

export const VERIFIERS = Symbol("VERIFIERS");

/** The services every edition has: audit, entitlements, policy and an optional quota gate. */
export const PLATFORM = Symbol("PLATFORM");

/** What the gateway needs from the platform layer (PlatformServices in @pulsehook/core). */
export const PLATFORM_SERVICES = Symbol("PLATFORM_SERVICES");

/** Authenticates `phs_` session tokens; provided by an edition with user accounts. */
export const SESSION_AUTHENTICATOR = Symbol("SESSION_AUTHENTICATOR");

/** The build's authorization rules (AccessRules): the gateway's permissions plus an edition's. */
export const ACCESS_RULES = Symbol("ACCESS_RULES");

/** User principals' access to organizations (MembershipDirectory); provided by an edition with user accounts. */
export const MEMBERSHIP_DIRECTORY = Symbol("MEMBERSHIP_DIRECTORY");

/** Describes principal kinds an edition adds, for GET /me; provided by the edition. */
export const PRINCIPAL_PROFILE = Symbol("PRINCIPAL_PROFILE");

export const SOURCE_CACHE = Symbol("SOURCE_CACHE");

/** String token (not a class/symbol) so test harnesses that load the compiled app through a different module graph can still resolve it. */
export const NATIVE_INGRESS = "NATIVE_INGRESS";
