import { type ValueOf } from "./const-enum";
import { HttpStatusCode } from "./http-status";

/** Stable machine-readable error codes: the `error.code` of every API response (and of the C++ ingress, which mirrors them). */
export const ErrorCode = {
  AuthenticationError: "AUTHENTICATION_ERROR",
  AuthorizationError: "AUTHORIZATION_ERROR",
  ConfigurationError: "CONFIGURATION_ERROR",
  Conflict: "CONFLICT",
  FeatureNotAvailable: "FEATURE_NOT_AVAILABLE",
  InfrastructureError: "INFRASTRUCTURE_ERROR",
  InternalError: "INTERNAL_ERROR",
  InvalidCursor: "INVALID_CURSOR",
  LimitExceeded: "LIMIT_EXCEEDED",
  MalformedBody: "MALFORMED_BODY",
  NotFound: "NOT_FOUND",
  OrganizationSuspended: "ORGANIZATION_SUSPENDED",
  PayloadTooLarge: "PAYLOAD_TOO_LARGE",
  PermanentDeliveryError: "PERMANENT_DELIVERY_ERROR",
  QuotaExceeded: "QUOTA_EXCEEDED",
  RateLimitExceeded: "RATE_LIMIT_EXCEEDED",
  SsrfBlocked: "SSRF_BLOCKED",
  TransientDeliveryError: "TRANSIENT_DELIVERY_ERROR",
  ValidationError: "VALIDATION_ERROR",
} as const;

export type ErrorCode = ValueOf<typeof ErrorCode>;

/**
 * Central domain/application error taxonomy (spec §29). Every error carries
 * a stable machine-readable `code` and a suggested `httpStatus` so a single
 * exception filter at the edge (apps/api) can map errors to responses without
 * each controller re-deriving status codes, and without ever leaking stack
 * traces in production responses.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;
  abstract readonly httpStatus: number;

  constructor(
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class ValidationError extends DomainError {
  readonly code = ErrorCode.ValidationError;
  readonly httpStatus = HttpStatusCode.BadRequest;
}

export class AuthenticationError extends DomainError {
  readonly code = ErrorCode.AuthenticationError;
  readonly httpStatus = HttpStatusCode.Unauthorized;
}

export class AuthorizationError extends DomainError {
  readonly code = ErrorCode.AuthorizationError;
  readonly httpStatus = HttpStatusCode.Forbidden;
}

export class NotFoundError extends DomainError {
  readonly code = ErrorCode.NotFound;
  readonly httpStatus = HttpStatusCode.NotFound;
}

export class ConflictError extends DomainError {
  readonly code = ErrorCode.Conflict;
  readonly httpStatus = HttpStatusCode.Conflict;
}

/**
 * A cursor-paginated list was asked to continue from a cursor whose anchor
 * row no longer exists (deleted since the cursor was issued). Distinct from
 * "no more results": silently returning an empty page here would truncate
 * every older row without telling the caller. The caller should restart
 * pagination from the first page.
 */
export class InvalidCursorError extends DomainError {
  readonly code = ErrorCode.InvalidCursor;
  readonly httpStatus = HttpStatusCode.BadRequest;
}

export class RateLimitError extends DomainError {
  readonly code = ErrorCode.RateLimitExceeded;
  readonly httpStatus = HttpStatusCode.TooManyRequests;

  constructor(
    message: string,
    public readonly retryAfterMs?: number,
    details?: Record<string, unknown>,
  ) {
    super(message, details);
  }
}

/** A usage quota decided by the limits provider is exhausted. */
export class QuotaExceededError extends DomainError {
  readonly code = ErrorCode.QuotaExceeded;
  readonly httpStatus = HttpStatusCode.TooManyRequests;
}

/** Creating another resource would exceed the organization's cap (targets.max, sources.max, ...). */
export class LimitExceededError extends DomainError {
  readonly code = ErrorCode.LimitExceeded;
  readonly httpStatus = HttpStatusCode.PaymentRequired;
}

/** The feature is switched off for the organization (replay.enabled, ...). */
export class FeatureNotAvailableError extends DomainError {
  readonly code = ErrorCode.FeatureNotAvailable;
  readonly httpStatus = HttpStatusCode.PaymentRequired;
}

/** The body exceeds the organization's payload limit (the global cap is enforced by the ingress). */
export class PayloadTooLargeError extends DomainError {
  readonly code = ErrorCode.PayloadTooLarge;
  readonly httpStatus = HttpStatusCode.PayloadTooLarge;
}

/**
 * The organization does not currently allow the operation: it is suspended,
 * or its limits provider refuses new webhooks (ADR-027). The code names the
 * reason so senders can tell it apart from auth failures.
 */
export class AccessBlockedError extends DomainError {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number = HttpStatusCode.Forbidden,
  ) {
    super(message);
  }
}

export class SsrfBlockedError extends DomainError {
  readonly code = ErrorCode.SsrfBlocked;
  readonly httpStatus = HttpStatusCode.UnprocessableEntity;
}

/** Delivery failure that SHOULD be retried (network blip, 5xx, timeout). */
export class TransientDeliveryError extends DomainError {
  readonly code = ErrorCode.TransientDeliveryError;
  readonly httpStatus = HttpStatusCode.BadGateway;
}

/** Delivery failure that should NOT be retried (4xx, malformed target, policy violation). */
export class PermanentDeliveryError extends DomainError {
  readonly code = ErrorCode.PermanentDeliveryError;
  readonly httpStatus = HttpStatusCode.UnprocessableEntity;
}

export class ConfigurationError extends DomainError {
  readonly code = ErrorCode.ConfigurationError;
  readonly httpStatus = HttpStatusCode.InternalServerError;
}

/** Downstream infrastructure (DB/Redis/queue) failure not caused by caller input. */
export class InfrastructureError extends DomainError {
  readonly code = ErrorCode.InfrastructureError;
  readonly httpStatus = HttpStatusCode.ServiceUnavailable;
}

export function isDomainError(err: unknown): err is DomainError {
  return err instanceof DomainError;
}
