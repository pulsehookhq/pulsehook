import { HttpException } from "@nestjs/common";
import { isDomainError, RateLimitError, HttpStatusCode, MS_PER_SECOND, ErrorCode, HttpHeader } from "@pulsehook/core";

export interface HttpErrorResponse {
  status: number;
  headers: Record<string, string>;
  body: { error: { code: string; message: string; requestId: string | undefined; details?: unknown } };
  /** True for 5xx: the caller logs the original error (with stack) under the request id. */
  logAsFailure: boolean;
}

/** body-parser / http-errors style errors carry a numeric status and an `expose` flag for client-safe messages. */
function isHttpErrorLike(err: unknown): err is { status: number; expose?: boolean; type?: string; message: string } {
  return typeof err === "object" && err !== null && typeof (err as { status?: unknown }).status === "number";
}

/**
 * The single mapping from any thrown value to an HTTP response (brief §29
 * "map errors to HTTP responses centrally"). Used by both the Express
 * exception filter and the native-ingress adapter, so the two ingress paths
 * cannot drift. Never exposes stack traces or internal messages for 5xx.
 */
export function toHttpResponse(exception: unknown, requestId: string | undefined): HttpErrorResponse {
  const headers: Record<string, string> = {};

  if (isDomainError(exception)) {
    const status = exception.httpStatus;
    const clientSafe = status < HttpStatusCode.InternalServerError;

    if (exception instanceof RateLimitError && exception.retryAfterMs) {
      headers[HttpHeader.RetryAfter] = Math.max(1, Math.ceil(exception.retryAfterMs / MS_PER_SECOND)).toString();
    }

    return {
      status,
      headers,
      body: {
        error: {
          code: exception.code,
          message: clientSafe ? exception.message : "Service temporarily unavailable",
          requestId,
          ...(clientSafe && exception.details ? { details: exception.details } : {}),
        },
      },
      logAsFailure: status >= HttpStatusCode.InternalServerError,
    };
  }

  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const response = exception.getResponse();

    const message =
      typeof response === "object" && response !== null && "message" in response
        ? (response as { message: unknown }).message
        : exception.message;

    return {
      status,
      headers,
      body: {
        error: {
          code:
            status === HttpStatusCode.NotFound
              ? ErrorCode.NotFound
              : status === HttpStatusCode.BadRequest
                ? ErrorCode.ValidationError
                : `HTTP_${status}`,
          message:
            status < HttpStatusCode.InternalServerError
              ? Array.isArray(message)
                ? "Request validation failed"
                : String(message)
              : "Internal server error",
          requestId,
          ...(status === HttpStatusCode.BadRequest && Array.isArray(message) ? { details: message } : {}),
        },
      },
      logAsFailure: status >= HttpStatusCode.InternalServerError,
    };
  }

  if (
    isHttpErrorLike(exception) &&
    exception.status >= HttpStatusCode.BadRequest &&
    exception.status < HttpStatusCode.InternalServerError
  ) {
    const status = exception.status;

    const code =
      exception.type === "entity.too.large"
        ? ErrorCode.PayloadTooLarge
        : exception.type === "entity.parse.failed"
          ? ErrorCode.MalformedBody
          : `HTTP_${status}`;

    return {
      status,
      headers,
      body: { error: { code, message: exception.expose ? exception.message : "Bad request", requestId } },
      logAsFailure: false,
    };
  }

  return {
    status: 500,
    headers,
    body: { error: { code: ErrorCode.InternalError, message: "Internal server error", requestId } },
    logAsFailure: true,
  };
}

/** Structured, redaction-safe description of an error for the failure log line. */
export function describeError(exception: unknown): Record<string, unknown> {
  return exception instanceof Error
    ? { name: exception.name, message: exception.message, stack: exception.stack }
    : { value: String(exception) };
}
