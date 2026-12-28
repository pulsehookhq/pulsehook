import {
  SsrfBlockedError,
  classifyHttpStatus,
  isRetryable,
  DeliveryOutcome,
  type FailureCategory,
  HttpStatusCode,
} from "@pulsehook/core";
import { DnsResolutionError, RequestDeadlineError } from "@pulsehook/security";

export interface ClassifiedOutcome {
  outcome: DeliveryOutcome;
  category: FailureCategory | null;
  retryable: boolean;
}

const NETWORK_CODES: Record<string, FailureCategory> = {
  UND_ERR_CONNECT_TIMEOUT: "connect_timeout",
  ETIMEDOUT: "connect_timeout",
  UND_ERR_HEADERS_TIMEOUT: "request_timeout",
  UND_ERR_BODY_TIMEOUT: "request_timeout",
  ECONNRESET: "connection_reset",
  EPIPE: "connection_reset",
  UND_ERR_SOCKET: "connection_reset",
  UND_ERR_CLOSED: "connection_reset",
  ECONNREFUSED: "connection_refused",
  EHOSTUNREACH: "connection_refused",
  ENETUNREACH: "connection_refused",
  EAI_AGAIN: "dns_transient",
  ENOTFOUND: "dns_transient",
};

function errorCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } };

  if (typeof e?.code === "string") return e.code;

  if (typeof e?.cause?.code === "string") return e.cause.code;

  return undefined;
}

/** Stable machine-readable code stored with a failed attempt: HTTP_<status>, else the error's code or name. */
export function attemptErrorCode(response: { statusCode: number } | null, err: unknown): string | null {
  if (response) return `HTTP_${response.statusCode}`;

  if (err === undefined) return null;

  const raw = errorCode(err) ?? (err as { name?: unknown } | null)?.name;

  return typeof raw === "string" ? raw.slice(0, 64) : "UNKNOWN";
}

/** Response side of the single retry-classification entry point (spec §12). */
export function classifyResponse(statusCode: number): ClassifiedOutcome {
  if (statusCode >= HttpStatusCode.Ok && statusCode < HttpStatusCode.MultipleChoices)
    return { outcome: DeliveryOutcome.Success, category: null, retryable: false };

  const category = classifyHttpStatus(statusCode);
  const retryable = isRetryable(category);

  return {
    outcome: retryable ? DeliveryOutcome.RetryableFailure : DeliveryOutcome.PermanentFailure,
    category,
    retryable,
  };
}

/**
 * Error side of the classifier. Everything that decides "retry or not" for a
 * thrown error lives here, backed by core's RETRYABLE set — no other code
 * path makes its own retry decision.
 */
export function classifyError(err: unknown): ClassifiedOutcome {
  if (err instanceof SsrfBlockedError) {
    const malformed = /not a valid URL|Protocol/.test(err.message);

    return {
      outcome: DeliveryOutcome.SsrfBlocked,
      category: malformed ? "malformed_destination" : "ssrf_blocked",
      retryable: false,
    };
  }

  if (err instanceof DnsResolutionError) {
    return { outcome: DeliveryOutcome.RetryableFailure, category: "dns_transient", retryable: true };
  }

  if (err instanceof RequestDeadlineError) {
    return { outcome: DeliveryOutcome.Timeout, category: "request_timeout", retryable: true };
  }

  const category = NETWORK_CODES[errorCode(err) ?? ""] ?? "unknown";

  if (category === "connect_timeout" || category === "request_timeout") {
    return { outcome: DeliveryOutcome.Timeout, category, retryable: true };
  }

  // Unknown errors are treated as retryable: dead-lettering on an
  // unrecognized (possibly transient) failure would lose events, while
  // retrying is bounded by the retry policy anyway.
  return {
    outcome: DeliveryOutcome.RetryableFailure,
    category,
    retryable: category === "unknown" ? true : isRetryable(category),
  };
}
