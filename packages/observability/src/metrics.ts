import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

/**
 * All metrics for one process. Labels are deliberately low-cardinality
 * (brief §27): provider names, outcomes, route *templates*, job names,
 * stage names — never tenant ids, event ids, target ids, URLs, or anything
 * attacker-controlled that could explode series count.
 *
 * Metric names follow the brief's list under the `pulsehook_` prefix.
 */
export const INGRESS_RESULTS = ["ok", "client_error", "server_error", "overloaded"] as const;

export type IngressResult = (typeof INGRESS_RESULTS)[number];

export const INGRESS_PARSE_ERROR_KINDS = [
  "framing",
  "smuggling",
  "limit",
  "timeout",
  "json",
  "content_type",
  "route",
] as const;

export type IngressParseErrorKind = (typeof INGRESS_PARSE_ERROR_KINDS)[number];

export const INGESTION_STAGES = [
  "policy",
  "lookup",
  "verify",
  "idempotency",
  "quota",
  "encrypt",
  "persist",
  "enqueue",
] as const;

/** Why an authorization check failed; a fixed set so the metric stays bounded. */
export const AUTHORIZATION_DENIAL_REASONS = ["not_member", "permission", "scope", "platform", "role_rule"] as const;

export type AuthorizationDenialReason = (typeof AUTHORIZATION_DENIAL_REASONS)[number];

export type IngestionStage = (typeof INGESTION_STAGES)[number];

export class PulseHookMetrics {
  readonly registry: Registry;

  readonly httpRequests: Counter<"method" | "route" | "status_code">;
  readonly httpRequestDuration: Histogram<"method" | "route" | "status_code">;
  readonly webhooksIngested: Counter<"provider" | "outcome">;
  readonly webhookVerificationFailures: Counter<"provider">;
  readonly idempotencyHits: Counter<"provider">;
  readonly ingestionStageDuration: Histogram<"stage">;
  readonly queueDepth: Gauge<"state">;
  readonly workerJobs: Counter<"job_name" | "result">;
  readonly deliveryAttempts: Counter<"outcome">;
  readonly deliveryFailures: Counter<"category">;
  readonly deliveryRetries: Counter<string>;
  readonly dlqEvents: Counter<"reason">;
  readonly ssrfBlocks: Counter<"stage">;
  readonly circuitBreakerOpens: Counter<string>;
  readonly circuitBreakerRejections: Counter<string>;
  readonly outboundDuration: Histogram<"outcome">;
  readonly outboxPublished: Counter<string>;
  readonly outboxPublishFailures: Counter<string>;
  readonly rateLimitRejections: Counter<"scope">;
  readonly rateLimiterDegraded: Counter<"scope">;
  readonly infrastructureErrors: Counter<"component">;
  readonly logTransportErrors: Counter<"transport">;
  readonly ingressRequests: Counter<"result">;
  readonly ingressParseErrors: Counter<"kind">;
  readonly ingressInflight: Gauge<string>;
  readonly ingressBufferBytes: Gauge<string>;
  readonly ingressBackendInfo: Gauge<"backend">;
  // --- Organizations and their limits (ADR-018, ADR-027). Labels are enums; never organization ids or emails. ---
  readonly organizationsTotal: Gauge<"status">;
  readonly limitRejections: Counter<"limit">;
  readonly sourceCache: Counter<"result">;
  readonly apiKeysCreated: Counter<string>;
  readonly apiKeysRevoked: Counter<string>;
  readonly authorizationDenied: Counter<"reason">;
  readonly auditEvents: Counter<"action">;
  readonly policyCache: Counter<"result">;
  readonly deliveriesHeld: Counter<"reason">;

  constructor(service: string, opts: { collectDefaults?: boolean } = {}) {
    this.registry = new Registry();
    this.registry.setDefaultLabels({ service });

    if (opts.collectDefaults !== false) {
      collectDefaultMetrics({ register: this.registry });
    }

    const r = [this.registry];

    this.httpRequests = new Counter({
      name: "pulsehook_http_requests_total",
      help: "HTTP requests handled by the management/Express server",
      labelNames: ["method", "route", "status_code"],
      registers: r,
    });

    this.httpRequestDuration = new Histogram({
      name: "pulsehook_http_request_duration_seconds",
      help: "HTTP request duration (management/Express server)",
      labelNames: ["method", "route", "status_code"],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: r,
    });

    this.webhooksIngested = new Counter({
      name: "pulsehook_webhook_ingestion_total",
      help: "Webhook ingestion results",
      labelNames: ["provider", "outcome"],
      registers: r,
    });

    this.webhookVerificationFailures = new Counter({
      name: "pulsehook_webhook_verification_failures_total",
      help: "Webhook signature verification failures",
      labelNames: ["provider"],
      registers: r,
    });

    this.idempotencyHits = new Counter({
      name: "pulsehook_webhook_duplicates_total",
      help: "Duplicate webhooks detected by idempotency",
      labelNames: ["provider"],
      registers: r,
    });

    this.ingestionStageDuration = new Histogram({
      name: "pulsehook_ingestion_stage_duration_seconds",
      help: "Time spent per ingestion stage (lookup, verify, idempotency, encrypt, persist, enqueue)",
      labelNames: ["stage"],
      buckets: [0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
      registers: r,
    });

    this.queueDepth = new Gauge({
      name: "pulsehook_queue_depth",
      help: "Delivery queue jobs by state",
      labelNames: ["state"],
      registers: r,
    });

    this.workerJobs = new Counter({
      name: "pulsehook_worker_jobs_total",
      help: "Worker jobs processed",
      labelNames: ["job_name", "result"],
      registers: r,
    });

    this.deliveryAttempts = new Counter({
      name: "pulsehook_delivery_total",
      help: "Outbound delivery attempts by outcome",
      labelNames: ["outcome"],
      registers: r,
    });

    this.deliveryFailures = new Counter({
      name: "pulsehook_delivery_failures_total",
      help: "Failed delivery attempts by failure category",
      labelNames: ["category"],
      registers: r,
    });

    this.deliveryRetries = new Counter({
      name: "pulsehook_delivery_retries_total",
      help: "Deliveries scheduled for retry",
      registers: r,
    });

    this.dlqEvents = new Counter({
      name: "pulsehook_dlq_total",
      help: "Events moved to the dead-letter queue",
      labelNames: ["reason"],
      registers: r,
    });

    this.ssrfBlocks = new Counter({
      name: "pulsehook_ssrf_blocked_total",
      help: "Outbound requests blocked by SSRF policy",
      labelNames: ["stage"],
      registers: r,
    });

    this.circuitBreakerOpens = new Counter({
      name: "pulsehook_circuit_breaker_open_total",
      help: "Circuit breaker transitions into OPEN",
      registers: r,
    });

    this.circuitBreakerRejections = new Counter({
      name: "pulsehook_circuit_breaker_rejections_total",
      help: "Deliveries deferred because the circuit was open",
      registers: r,
    });

    this.outboundDuration = new Histogram({
      name: "pulsehook_delivery_latency_seconds",
      help: "Outbound delivery latency",
      labelNames: ["outcome"],
      buckets: [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
      registers: r,
    });

    this.outboxPublished = new Counter({
      name: "pulsehook_outbox_published_total",
      help: "Outbox rows published to the queue",
      registers: r,
    });

    this.outboxPublishFailures = new Counter({
      name: "pulsehook_outbox_publish_failures_total",
      help: "Outbox publish failures",
      registers: r,
    });

    this.rateLimitRejections = new Counter({
      name: "pulsehook_rate_limit_rejections_total",
      help: "Requests rejected or deferred by rate limiting",
      labelNames: ["scope"],
      registers: r,
    });

    this.rateLimiterDegraded = new Counter({
      name: "pulsehook_rate_limiter_degraded_total",
      help: "Rate limiter decisions made while Redis was unavailable (failed open)",
      labelNames: ["scope"],
      registers: r,
    });

    this.infrastructureErrors = new Counter({
      name: "pulsehook_infrastructure_errors_total",
      help: "Infrastructure dependency errors",
      labelNames: ["component"],
      registers: r,
    });

    this.logTransportErrors = new Counter({
      name: "pulsehook_log_transport_errors_total",
      help: "Errors from optional log transports",
      labelNames: ["transport"],
      registers: r,
    });

    this.ingressRequests = new Counter({
      name: "pulsehook_ingress_requests_total",
      help: "Requests handled by the native ingress by result class",
      labelNames: ["result"],
      registers: r,
    });

    this.ingressParseErrors = new Counter({
      name: "pulsehook_ingress_parse_errors_total",
      help: "Requests the native ingress rejected before reaching the application",
      labelNames: ["kind"],
      registers: r,
    });

    this.ingressInflight = new Gauge({
      name: "pulsehook_ingress_inflight",
      help: "Requests handed to the application by the native ingress and not yet answered",
      registers: r,
    });

    this.ingressBufferBytes = new Gauge({
      name: "pulsehook_ingress_buffer_bytes",
      help: "Bytes of request bodies currently held by the native ingress (bounded by INGRESS_BUFFER_BUDGET_BYTES)",
      registers: r,
    });

    this.ingressBackendInfo = new Gauge({
      name: "pulsehook_ingress_backend_info",
      help: "1 for the I/O backend the native ingress selected (io_uring, epoll) or 'node' when the Express path is used",
      labelNames: ["backend"],
      registers: r,
    });

    this.organizationsTotal = new Gauge({
      name: "pulsehook_organizations_total",
      help: "Organizations by status (refreshed on scrape)",
      labelNames: ["status"],
      registers: r,
    });

    this.limitRejections = new Counter({
      name: "pulsehook_limit_rejections_total",
      help: "Requests refused by an organization's cap or by a feature switched off for it",
      labelNames: ["limit"],
      registers: r,
    });

    this.sourceCache = new Counter({
      name: "pulsehook_source_cache_total",
      help: "Webhook source lookups on the ingest path by outcome (hit answered from memory, miss read the database)",
      labelNames: ["result"],
      registers: r,
    });

    this.apiKeysCreated = new Counter({
      name: "pulsehook_api_key_created_total",
      help: "Customer API keys created",
      registers: r,
    });

    this.apiKeysRevoked = new Counter({
      name: "pulsehook_api_key_revoked_total",
      help: "Customer API keys revoked",
      registers: r,
    });

    this.authorizationDenied = new Counter({
      name: "pulsehook_authorization_denied_total",
      help: "Control-plane authorization denials, by reason",
      labelNames: ["reason"],
      registers: r,
    });

    this.auditEvents = new Counter({
      name: "pulsehook_audit_events_total",
      help: "Audit log entries written, by action",
      labelNames: ["action"],
      registers: r,
    });

    this.policyCache = new Counter({
      name: "pulsehook_policy_cache_total",
      help: "Organization policy lookups by where they were answered (local, redis, compiled)",
      labelNames: ["result"],
      registers: r,
    });

    this.deliveriesHeld = new Counter({
      name: "pulsehook_deliveries_held_total",
      help: "Deliveries deferred by organization policy (suspension, concurrency, organization rate)",
      labelNames: ["reason"],
      registers: r,
    });
  }

  async render(): Promise<{ contentType: string; body: string }> {
    return { contentType: this.registry.contentType, body: await this.registry.metrics() };
  }
}
