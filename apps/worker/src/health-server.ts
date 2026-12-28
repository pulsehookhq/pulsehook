import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { PulseHookMetrics } from "@pulsehook/observability";
import { HttpStatusCode, HttpHeader, MediaType } from "@pulsehook/core";

export interface HealthProbe {
  ready(): Promise<{ ready: boolean; checks: Record<string, boolean> }>;
}

/**
 * Minimal HTTP surface for the worker (it has no API): liveness, readiness
 * and Prometheus metrics for orchestrators and scrapers. Deliberately exposes
 * nothing else.
 */
export function startHealthServer(
  port: number,
  probe: HealthProbe,
  metrics: PulseHookMetrics,
  /** When set, GET /metrics needs `Authorization: Bearer <token>` (the same METRICS_AUTH_TOKEN as the API's). */
  metricsAuthToken: string | null = null,
): Promise<Server> {
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];

    const json = (status: number, body: unknown) => {
      res.writeHead(status, { [HttpHeader.ContentType]: MediaType.Json });
      res.end(JSON.stringify(body));
    };

    if (req.method !== "GET") return json(405, { error: "method not allowed" });

    if (path === "/health") return json(200, { status: "ok", uptimeSeconds: Math.round(process.uptime()) });

    if (path === "/ready") {
      probe
        .ready()
        .then((r) => json(r.ready ? 200 : 503, { status: r.ready ? "ready" : "not_ready", checks: r.checks }))
        .catch(() => json(503, { status: "not_ready" }));

      return;
    }

    if (path === "/metrics") {
      if (metricsAuthToken) {
        const header = req.headers.authorization ?? "";
        const presented = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
        const a = createHash("sha256").update(presented).digest();
        const b = createHash("sha256").update(metricsAuthToken).digest();

        if (!timingSafeEqual(a, b)) return json(401, { error: "invalid metrics token" });
      }

      metrics
        .render()
        .then(({ contentType, body }) => {
          res.writeHead(HttpStatusCode.Ok, { [HttpHeader.ContentType]: contentType });
          res.end(body);
        })
        .catch(() => json(500, { error: "metrics unavailable" }));

      return;
    }

    json(404, { error: "not found" });
  });

  return new Promise((resolve) => server.listen(port, "0.0.0.0", () => resolve(server)));
}
