import { randomUUID } from "node:crypto";
import { Inject, Injectable, type BeforeApplicationShutdown, type OnApplicationBootstrap } from "@nestjs/common";
import type { AppConfig } from "@pulsehook/config";
import { NativeIngressServer, type IngressRequest, type NativeStats } from "@pulsehook/ingress-cpp";
import type { Logger, PulseHookMetrics } from "@pulsehook/observability";
import { describeError, toHttpResponse } from "../common/http/http-error-mapping";
import { IngestionService, type IngestResult } from "../ingestion/ingestion.service";
import { APP_CONFIG, LOGGER, METRICS } from "../tokens";
import { MS_PER_SECOND, HttpHeader, MediaType } from "@pulsehook/core";

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** Route template used for HTTP metrics/logs so native and Express paths share one series. */
const INGEST_ROUTE = "/api/v1/webhooks/ingest/:tenantId";
const STATS_SYNC_INTERVAL_MS = 5_000;

export interface IngressSnapshot {
  mode: "native" | "node";
  backend: "io_uring" | "epoll" | "node";
  port: number | null;
  threads: number;
  state: string;
  inflight: number;
  bufferBytesUsed: number;
  bufferBytesLimit: number;
  connectionsActive: number;
  requestsTotal: number;
  requestsDispatched: number;
  overloaded: number;
  appTimeouts: number;
  staleResponses: number;
  parseErrors: {
    framing: number;
    smuggling: number;
    limit: number;
    timeout: number;
    json: number;
    contentType: number;
    route: number;
  };
}

/**
 * Bridges the C++ ingress (ADR-002) to the ingestion pipeline. In
 * INGRESS_MODE=native this is the only production path for webhooks: the
 * addon owns the listening socket, does framing/limits/routing/JSON
 * validation, and hands each request here exactly once. This class only
 * maps it to IngestRequest, runs the unchanged IngestionService, and maps
 * the outcome back through the same error mapping the Express filter uses
 * (toHttpResponse), so both paths answer identically.
 */
@Injectable()
export class NativeIngressService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private server: NativeIngressServer | undefined;
  private port: number | null = null;
  private backend: "io_uring" | "epoll" | "node" = "node";
  private lastStats: NativeStats | undefined;
  private syncTimer: NodeJS.Timeout | undefined;
  private readonly log: Logger;
  /** Guards against a second finish() for the same request (e.g. a throw inside finish()'s own success-path logging looping back through the error branch) double-emitting metrics and the completion log line. */
  private readonly finished = new WeakSet<IngressRequest>();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly ingestion: IngestionService,
    @Inject(METRICS) private readonly metrics: PulseHookMetrics,
    @Inject(LOGGER) logger: Logger,
  ) {
    this.log = logger.child({ component: "native-ingress" });
  }

  get enabled(): boolean {
    return this.config.ingress.mode === "native";
  }

  /** Port the ingress listens on (ephemeral ports resolved), or null in node mode / before start. */
  get listeningPort(): number | null {
    return this.port;
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) {
      this.metrics.ingressBackendInfo.set({ backend: "node" }, 1);

      return;
    }

    const ingress = this.config.ingress;

    this.server = new NativeIngressServer(
      {
        host: ingress.host,
        port: ingress.port,
        threads: ingress.threads,
        ioBackend: ingress.ioBackend,
        bodyMode: ingress.bodyMode,
        queueLimit: ingress.limits.maxInflight,
        limits: {
          maxConnections: ingress.limits.maxConnections,
          maxInflight: ingress.limits.maxInflight,
          maxRequestLineBytes: ingress.limits.maxRequestLineBytes,
          maxHeaderBytes: ingress.limits.maxHeaderBytes,
          maxHeaders: ingress.limits.maxHeaders,
          maxBodyBytes: ingress.limits.maxBodyBytes,
          maxRequestsPerConnection: ingress.limits.maxRequestsPerConnection,
          headerTimeoutMs: ingress.limits.headerTimeoutMs,
          bodyTimeoutMs: ingress.limits.bodyTimeoutMs,
          keepAliveIdleMs: ingress.limits.keepAliveIdleMs,
          responseTimeoutMs: ingress.limits.responseTimeoutMs,
          bufferBudgetBytes: ingress.limits.bufferBudgetBytes,
        },
      },
      (request) => this.handle(request),
    );

    const started = this.server.start();

    this.port = started.port;
    this.backend = started.backend;
    this.metrics.ingressBackendInfo.set({ backend: started.backend }, 1);
    this.syncTimer = setInterval(() => this.refreshMetrics(), STATS_SYNC_INTERVAL_MS);
    this.syncTimer.unref();

    this.log.info(
      {
        host: ingress.host,
        port: started.port,
        backend: started.backend,
        ioBackendRequested: ingress.ioBackend,
        ioUringErrno: started.ioUringErrno,
        threads: started.threads,
        bodyMode: ingress.bodyMode,
        maxBodyBytes: ingress.limits.maxBodyBytes,
      },
      "native ingress listening",
    );
  }

  /**
   * beforeApplicationShutdown runs before any onApplicationShutdown hook, so
   * in-flight webhooks drain while Redis and the database (closed by
   * InfrastructureModule.onApplicationShutdown) are still connected.
   */
  async beforeApplicationShutdown(): Promise<void> {
    if (this.syncTimer) clearInterval(this.syncTimer);

    if (!this.server) return;

    // In-flight requests get up to the response timeout to finish; the
    // addon force-closes what remains after that.
    await this.server.close(this.config.ingress.limits.responseTimeoutMs);
    this.refreshMetrics();
    this.log.info("native ingress closed");
  }

  /** Copies the addon's counters into Prometheus (deltas) and gauges (levels). Cheap; called before every scrape. */
  refreshMetrics(): void {
    if (!this.server) return;

    const now = this.server.stats();
    const prev = this.lastStats;
    const delta = (key: keyof NativeStats): number => Number(now[key]) - (prev ? Number(prev[key]) : 0);
    const overloaded = delta("overloaded");

    const counts: Array<["ok" | "client_error" | "server_error" | "overloaded", number]> = [
      ["ok", delta("responses2xx")],
      ["client_error", delta("responses4xx")],
      ["server_error", delta("responses5xx") - overloaded],
      ["overloaded", overloaded],
    ];

    for (const [result, n] of counts) if (n > 0) this.metrics.ingressRequests.inc({ result }, n);

    const parse: Array<[string, number]> = [
      ["framing", delta("parseErrorsFraming")],
      ["smuggling", delta("parseErrorsSmuggling")],
      ["limit", delta("parseErrorsLimit")],
      ["timeout", delta("parseErrorsTimeout")],
      ["json", delta("jsonInvalid")],
      ["content_type", delta("unsupportedMediaType")],
      ["route", delta("routeNotFound") + delta("methodNotAllowed")],
    ];

    for (const [kind, n] of parse) if (n > 0) this.metrics.ingressParseErrors.inc({ kind }, n);

    this.metrics.ingressInflight.set(now.inflight);
    this.metrics.ingressBufferBytes.set(now.bufferBytesUsed);
    this.lastStats = now;
  }

  snapshot(): IngressSnapshot {
    const s = this.server?.stats();

    return {
      mode: this.enabled ? "native" : "node",
      backend: this.backend,
      port: this.port,
      threads: s?.threads ?? 0,
      state: s?.state ?? (this.enabled ? "created" : "disabled"),
      inflight: s?.inflight ?? 0,
      bufferBytesUsed: s?.bufferBytesUsed ?? 0,
      bufferBytesLimit: s?.bufferBytesLimit ?? 0,
      connectionsActive: s?.connectionsActive ?? 0,
      requestsTotal: s?.requestsTotal ?? 0,
      requestsDispatched: s?.requestsDispatched ?? 0,
      overloaded: s?.overloaded ?? 0,
      appTimeouts: s?.appTimeouts ?? 0,
      staleResponses: s?.staleResponses ?? 0,
      parseErrors: {
        framing: s?.parseErrorsFraming ?? 0,
        smuggling: s?.parseErrorsSmuggling ?? 0,
        limit: s?.parseErrorsLimit ?? 0,
        timeout: s?.parseErrorsTimeout ?? 0,
        json: s?.jsonInvalid ?? 0,
        contentType: s?.unsupportedMediaType ?? 0,
        route: (s?.routeNotFound ?? 0) + (s?.methodNotAllowed ?? 0),
      },
    };
  }

  /**
   * Runs inside the ThreadSafeFunction callback: a synchronous throw here
   * would become a fatal exception for the whole process, so everything is
   * guarded and every request is answered exactly once.
   */
  private handle(request: IngressRequest): void {
    let requestId = "unknown";
    const start = process.hrtime.bigint();

    try {
      const inbound = request.headers[HttpHeader.XRequestId];

      requestId = inbound && SAFE_REQUEST_ID.test(inbound) ? inbound : randomUUID();
      this.dispatch(request, requestId, start);
    } catch (err) {
      this.log.error({ requestId, err: describeError(err) }, "native ingress handler failed synchronously");
      const mapped = toHttpResponse(err, requestId);

      try {
        this.finish(request, requestId, start, mapped.status, mapped.headers, mapped.body);
      } catch {
        // Nothing else can be done; the C++ side answers 503 after the response timeout.
      }
    }
  }

  private dispatch(request: IngressRequest, requestId: string, start: bigint): void {
    this.ingestion
      .ingest({
        tenantId: request.tenantId,
        sourceId: request.sourceId || undefined,
        rawBody: request.body,
        headers: request.headers,
        requestId,
      })
      .then((result: IngestResult) =>
        this.finish(request, requestId, start, result.status === "accepted" ? 202 : 200, {}, result),
      )
      .catch((err: unknown) => {
        const mapped = toHttpResponse(err, requestId);

        if (mapped.logAsFailure) {
          this.log.error({ requestId, err: describeError(err) }, "unhandled error while ingesting webhook");
        }

        this.finish(request, requestId, start, mapped.status, mapped.headers, mapped.body);
      })
      .catch((err: unknown) => {
        // finish() itself failed; never let it become an unhandled rejection.
        this.log.error({ requestId, err: describeError(err) }, "native ingress could not send a response");
      });
  }

  private finish(
    request: IngressRequest,
    requestId: string,
    start: bigint,
    status: number,
    headers: Record<string, string>,
    body: unknown,
  ): void {
    if (this.finished.has(request)) {
      this.log.warn({ requestId }, "finish() called more than once for the same request; ignoring");

      return;
    }

    this.finished.add(request);

    const delivered = this.server?.respond(request.id, {
      status,
      headers: { ...headers, [HttpHeader.ContentType]: MediaType.Json, [HttpHeader.XRequestId]: requestId },
      body: JSON.stringify(body),
    });

    const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
    const labels = { method: request.method, route: INGEST_ROUTE, status_code: String(status) };

    this.metrics.httpRequests.inc(labels);
    this.metrics.httpRequestDuration.observe(labels, durationSeconds);

    this.log.info(
      {
        requestId,
        method: request.method,
        route: INGEST_ROUTE,
        statusCode: status,
        durationMs: Math.round(durationSeconds * MS_PER_SECOND),
        ingress: this.backend,
        // Time the request waited between the ingress thread and this handler.
        handoffMs: Math.max(0, Number(start - request.dispatchedAtNs) / 1e6),
        ...(delivered === false ? { stale: true } : {}),
      },
      "request completed",
    );
  }
}
