/**
 * Wire values the dashboard reads from the management API. They mirror
 * `@pulsehook/core` on purpose: the dashboard is a separate deployable that
 * only talks to the API over HTTP, so it does not import the backend
 * packages. A value that changes there must change here too.
 *
 * Each export is a `const` object plus a same-named type, so
 * `EventStatus.Failed` is the value and `EventStatus` is the union type.
 */
type ValueOf<T> = T[keyof T];

export const TenantStatus = { Active: "active", Suspended: "suspended", Deleted: "deleted" } as const;

export type TenantStatus = ValueOf<typeof TenantStatus>;

export const OperatorRole = { Viewer: "viewer", Operator: "operator", Admin: "admin" } as const;

export type OperatorRole = ValueOf<typeof OperatorRole>;

export const EventStatus = {
  Received: "received",
  Queued: "queued",
  Delivering: "delivering",
  Delivered: "delivered",
  Failed: "failed",
  DeadLettered: "dead_lettered",
} as const;

export type EventStatus = ValueOf<typeof EventStatus>;

export const DeliveryOutcome = {
  Success: "success",
  RetryableFailure: "retryable_failure",
  PermanentFailure: "permanent_failure",
  SsrfBlocked: "ssrf_blocked",
  Timeout: "timeout",
} as const;

export type DeliveryOutcome = ValueOf<typeof DeliveryOutcome>;

export const CircuitBreakerState = { Closed: "closed", Open: "open", HalfOpen: "half_open" } as const;

export type CircuitBreakerState = ValueOf<typeof CircuitBreakerState>;

export const EnvironmentType = { Production: "production", Staging: "staging", Development: "development" } as const;

export type EnvironmentType = ValueOf<typeof EnvironmentType>;

export const ApiKeyStatus = { Active: "active", Revoked: "revoked", Expired: "expired" } as const;

export type ApiKeyStatus = ValueOf<typeof ApiKeyStatus>;

export const PrincipalKind = { User: "user", ApiKey: "api_key", Operator: "operator" } as const;

export type PrincipalKind = ValueOf<typeof PrincipalKind>;

/** Badge labels for a resource that is switched on or off (a boolean `active` flag on the API). */
export const ActivationState = { Active: "active", Disabled: "disabled" } as const;

export type ActivationState = ValueOf<typeof ActivationState>;

/** Every member of a const object, for building filters and selects. */
export function valuesOf<T extends Readonly<Record<string, string>>>(enumObject: T): ValueOf<T>[] {
  return Object.values(enumObject) as ValueOf<T>[];
}
