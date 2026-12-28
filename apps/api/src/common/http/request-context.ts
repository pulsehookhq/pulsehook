import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { Logger, PulseHookMetrics } from "@pulsehook/observability";
import { MS_PER_SECOND, HttpHeader } from "@pulsehook/core";

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

export type ContextRequest = Request & { id?: string; log?: Logger; principal?: { name: string } };

/** The request facts audit entries carry. The address is the socket peer unless TRUST_PROXY trusts the hops in front. */
export function requestMeta(req: ContextRequest): { requestId?: string; ipAddress: string | null } {
  return { requestId: req.id, ipAddress: req.ip ?? req.socket?.remoteAddress ?? null };
}

/**
 * Assigns a request/correlation id, a child logger bound to it, and records
 * one structured completion log line + HTTP metrics per request.
 * An inbound X-Request-Id is honoured only if it matches a conservative
 * charset, so a client can't inject arbitrary content into logs via it.
 * Logs never include headers or bodies (spec §22.1).
 */
export function requestContextMiddleware(logger: Logger, metrics: PulseHookMetrics) {
  return (req: ContextRequest, res: Response, next: NextFunction): void => {
    const inbound = req.header(HttpHeader.XRequestId);
    const id = inbound && SAFE_REQUEST_ID.test(inbound) ? inbound : randomUUID();

    req.id = id;
    req.log = logger.child({ requestId: id });
    res.setHeader("X-Request-Id", id);

    const start = process.hrtime.bigint();

    res.on("finish", () => {
      const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
      // Route *template* (e.g. /api/v1/events/:eventId), never the raw URL, to
      // keep metric cardinality bounded; unmatched paths collapse to one label.
      const route = req.route?.path ? `${req.baseUrl ?? ""}${req.route.path as string}` : "unmatched";
      const labels = { method: req.method, route, status_code: String(res.statusCode) };

      metrics.httpRequests.inc(labels);
      metrics.httpRequestDuration.observe(labels, durationSeconds);

      req.log?.info(
        {
          method: req.method,
          route,
          statusCode: res.statusCode,
          durationMs: Math.round(durationSeconds * MS_PER_SECOND),
          principal: req.principal?.name,
        },
        "request completed",
      );
    });

    next();
  };
}
