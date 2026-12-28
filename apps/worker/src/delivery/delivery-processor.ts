import { DelayedError, type Job } from "bullmq";
import type { AppConfig } from "@pulsehook/config";
import {
  computeBackoffMs,
  type BackoffConfig,
  type DeliveryTarget,
  type EventRecord,
  type OrganizationPolicy,
  type StorageRepository,
  DeliveryOrigin,
  EventProcessingStatus,
  CircuitBreakerState,
  DeliveryOutcome,
  MS_PER_SECOND,
  HttpHeader,
  MediaType,
} from "@pulsehook/core";
import type { Logger, PulseHookMetrics } from "@pulsehook/observability";
import type {
  ConcurrencyLimiter,
  DeliveryJobData,
  JobName,
  RealtimeBus,
  CircuitPermission,
  RedisCircuitBreakerStore,
  RedisRateLimiter,
  TokenBucketConfig,
} from "@pulsehook/queue";
import {
  sanitizeResponseHeaders,
  ssrfSafeRequest,
  type OutboundConnectionPool,
  truncateResponseBody,
  type EnvelopeEncryptionService,
  type OutboundResponse,
} from "@pulsehook/security";
import { attemptErrorCode, classifyError, classifyResponse, type ClassifiedOutcome } from "./failure-classifier";

export interface DeliveryDependencies {
  config: AppConfig;
  storage: StorageRepository;
  encryption: EnvelopeEncryptionService;
  circuitBreaker: RedisCircuitBreakerStore;
  rateLimiter: RedisRateLimiter;
  realtime: RealtimeBus;
  metrics: PulseHookMetrics;
  logger: Logger;
  /** The compiled organization policy (ADR-018), from the control plane's cache. */
  policy: { get(organizationId: string): Promise<OrganizationPolicy | null> };
  concurrency: ConcurrencyLimiter;
  /** A concurrency slot's lease: renewed while the delivery runs, so only a crashed worker's slot expires. */
  concurrencyLeaseMs: number;
  /** Injectable for deterministic tests. */
  random?: () => number;
  /** Test seam: defaults to the SSRF-safe client. Production never overrides it. */
  send?: typeof ssrfSafeRequest;
  /** Keep-alive connections for deliveries (ADR-024); absent means a fresh connection per request. */
  pool?: OutboundConnectionPool | null;
}

export type DeliveryResult =
  | { result: "delivered"; attempt: number; httpStatus: number }
  | { result: "dead_lettered"; attempt: number; reason: string }
  | { result: "skipped"; reason: string };

const USER_AGENT = "PulseHook/1.0 (+webhook-delivery)";

function effectiveRetryPolicy(config: AppConfig, target: DeliveryTarget): BackoffConfig {
  return { ...config.retry, ...(target.retryPolicyOverride ?? {}) };
}

/** Logs the destination's origin only — paths/queries can carry tokens. */
function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "<invalid-url>";
  }
}

/**
 * One delivery attempt per job execution:
 *   load → organization policy → rate limits (organization, target) →
 *   organization concurrency → circuit breaker → decrypt → SSRF-validated,
 *   pinned HTTP request → classify → persist attempt (with its delivery
 *   chain and request size: the facts an extension meters from, ADR-027) →
 *   success | reschedule | DLQ.
 *
 * Retries are rescheduled here (moveToDelayed + DelayedError) rather than by
 * throwing, so the target's own retry policy applies and so waits caused by
 * an open circuit, a rate or concurrency limit, or an organization hold do
 * NOT consume retry budget. Throwing is reserved for processing failures
 * (e.g. the database is down), which BullMQ retries with its own bounded
 * backoff. The SSRF policy applies whatever the organization's limits or role.
 */
export class DeliveryProcessor {
  private readonly send: typeof ssrfSafeRequest;

  constructor(private readonly deps: DeliveryDependencies) {
    this.send = deps.send ?? ssrfSafeRequest;
  }

  async process(job: Job<DeliveryJobData, unknown, JobName>, token: string | undefined): Promise<DeliveryResult> {
    const { config, storage, metrics } = this.deps;
    const attempt = job.data.attempt ?? 1;
    const isReplay = job.data.origin !== DeliveryOrigin.Ingest;

    const log = this.deps.logger.child({
      jobId: job.id,
      eventId: job.data.eventId,
      targetId: job.data.targetId,
      attempt,
      origin: job.data.origin,
    });

    const [event, target] = await Promise.all([
      storage.getEvent(job.data.eventId),
      storage.getDeliveryTarget(job.data.targetId),
    ]);

    if (!event || !target) {
      log.warn("event or target no longer exists; nothing to deliver");
      metrics.workerJobs.inc({ job_name: job.name, result: "skipped" });

      return { result: "skipped", reason: "missing_event_or_target" };
    }

    if (!target.active) {
      log.info("target is inactive; delivery skipped");
      metrics.workerJobs.inc({ job_name: job.name, result: "skipped" });

      return { result: "skipped", reason: "target_inactive" };
    }

    const policy = await this.deps.policy.get(event.tenantId);

    if (!policy) {
      log.warn("organization no longer exists; nothing to deliver");
      metrics.workerJobs.inc({ job_name: job.name, result: "skipped" });

      return { result: "skipped", reason: "organization_missing" };
    }

    if (!policy.delivery.allowed) {
      // Suspended (or deleted) organization: hold the delivery without
      // consuming retries, re-checking periodically, and dead-letter it
      // (replayable) if the hold outlasts DELIVERY_POLICY_MAX_HOLD_MS.
      const reason = policy.delivery.reason ?? "organization_blocked";
      const heldSince = job.data.heldSince ?? Date.now();

      if (Date.now() - heldSince >= config.controlPlane.delivery.policyMaxHoldMs) {
        await this.deadLetter(event, target, attempt, `delivery_blocked:${reason}`, reason, null, log);
        metrics.workerJobs.inc({ job_name: job.name, result: "dead_lettered" });

        return { result: EventProcessingStatus.DeadLettered, attempt, reason: `delivery_blocked:${reason}` };
      }

      metrics.deliveriesHeld.inc({ reason });

      if (job.data.heldSince === undefined) await job.updateData({ ...job.data, heldSince });

      return this.defer(
        job,
        token,
        config.controlPlane.delivery.policyRecheckMs,
        `held by organization policy (${reason})`,
        log,
      );
    }

    if (job.data.heldSince !== undefined) await job.updateData({ ...job.data, heldSince: undefined });

    // Rate limits before the breaker, so a rate-limited job never holds a
    // half-open probe slot it isn't going to use: the organization's
    // rate across all its targets, then the target's own rate.
    if (policy.deliveryRate) {
      const orgRate = await this.deps.rateLimiter.consume("delivery-org", event.tenantId, {
        capacity: policy.deliveryRate.burst,
        refillPerSec: policy.deliveryRate.perSec,
      });

      if (orgRate.degraded) metrics.rateLimiterDegraded.inc({ scope: "delivery" });

      if (!orgRate.allowed) {
        metrics.deliveriesHeld.inc({ reason: "organization_rate" });

        return this.defer(job, token, Math.max(orgRate.retryAfterMs, 50), "organization delivery rate", log);
      }
    }

    const targetBucket: TokenBucketConfig = target.rateLimitPerSec
      ? { capacity: Math.max(1, Math.ceil(target.rateLimitPerSec * 2)), refillPerSec: target.rateLimitPerSec }
      : config.rateLimit.delivery;

    const rate = await this.deps.rateLimiter.consume("delivery", target.id, targetBucket);

    if (rate.degraded) metrics.rateLimiterDegraded.inc({ scope: "delivery" });

    if (!rate.allowed) {
      metrics.rateLimitRejections.inc({ scope: "delivery" });

      return this.defer(job, token, Math.max(rate.retryAfterMs, 50), "delivery rate limit", log);
    }

    // Concurrency is not a rate: at most N of this organization's deliveries
    // in flight across all workers, held as leases that expire with the lock.
    const lease = policy.deliveryConcurrency !== null ? `job:${job.id}` : null;

    if (lease) {
      const slot = await this.deps.concurrency.acquire(
        "delivery",
        event.tenantId,
        lease,
        policy.deliveryConcurrency!,
        this.deps.concurrencyLeaseMs,
      );

      if (!slot.allowed) {
        metrics.deliveriesHeld.inc({ reason: "organization_concurrency" });
        const random = this.deps.random ?? Math.random;

        return this.defer(job, token, 250 + Math.floor(random() * 750), "organization delivery concurrency", log);
      }
    }

    const stopKeepAlive = lease
      ? this.deps.concurrency.keepAlive(
          "delivery",
          event.tenantId,
          lease,
          policy.deliveryConcurrency!,
          this.deps.concurrencyLeaseMs,
        )
      : null;

    try {
      return await this.attempt(job, token, event, target, policy, attempt, isReplay, log);
    } finally {
      stopKeepAlive?.();

      if (lease) await this.deps.concurrency.release("delivery", event.tenantId, lease);
    }
  }

  private async attempt(
    job: Job<DeliveryJobData, unknown, JobName>,
    token: string | undefined,
    event: EventRecord,
    target: DeliveryTarget,
    policy: OrganizationPolicy,
    attempt: number,
    isReplay: boolean,
    log: Logger,
  ): Promise<DeliveryResult> {
    const { config, storage, metrics } = this.deps;
    let permission: CircuitPermission;

    try {
      permission = await this.deps.circuitBreaker.acquirePermission(target.id);
    } catch (err) {
      // Redis CAS contention alone must not fail an otherwise healthy delivery (mirrors recordBreaker below): fail open.
      metrics.infrastructureErrors.inc({ component: "redis" });

      log.warn(
        { err: { message: (err as Error).message } },
        "circuit breaker permission check failed; allowing delivery",
      );

      permission = { allowed: true, isProbe: false, state: CircuitBreakerState.Closed };
    }

    if (!permission.allowed) {
      metrics.circuitBreakerRejections.inc();

      return this.defer(job, token, config.circuitBreaker.openDurationMs, "circuit open", log);
    }

    // Decrypt before sending. An authentication-tag failure means the stored
    // payload or target headers were tampered with (or the key is missing):
    // retrying can't fix that, so it is dead-lettered immediately and never
    // sent anywhere (spec §10, §25 "encryption tampering").
    let body: Buffer;
    let headers: Record<string, string>;

    try {
      body = this.deps.encryption.decrypt(event.payloadCiphertext);
      headers = this.buildHeaders(event, target, attempt);
    } catch (err) {
      log.error(
        { err: { name: (err as Error).name, message: (err as Error).message } },
        "payload decryption failed; refusing to deliver",
      );

      await this.deadLetter(
        event,
        target,
        attempt,
        "permanent_failure:payload_integrity",
        "payload_integrity",
        null,
        log,
      );

      metrics.workerJobs.inc({ job_name: job.name, result: "dead_lettered" });

      return { result: EventProcessingStatus.DeadLettered, attempt, reason: "permanent_failure:payload_integrity" };
    }

    await this.bestEffort(() => storage.updateEventStatus(event.id, EventProcessingStatus.Delivering), log);

    const started = process.hrtime.bigint();
    let response: OutboundResponse | null = null;
    let classified: ClassifiedOutcome;
    let sendError: unknown;

    try {
      response = await this.send(target.destinationUrl, {
        method: "POST",
        headers,
        body,
        allowHttp: config.delivery.allowInsecureHttp,
        allowPrivateNetwork: config.delivery.allowPrivateNetwork,
        privateNetworkAllowlist: config.delivery.privateNetworkAllowlist,
        maxRedirects: config.delivery.maxRedirects,
        connectTimeoutMs: config.delivery.connectTimeoutMs,
        headersTimeoutMs: Math.min(config.delivery.headersTimeoutMs, target.timeoutMs),
        requestTimeoutMs: Math.min(config.delivery.totalTimeoutMs, target.timeoutMs),
        maxResponseBytes: config.delivery.maxResponseBytes,
        truncateOversizedBody: true,
        ...(this.deps.pool ? { pool: this.deps.pool } : {}),
      });

      classified = classifyResponse(response.statusCode);
    } catch (err) {
      sendError = err;
      classified = classifyError(err);

      if (classified.outcome === DeliveryOutcome.SsrfBlocked) {
        const stage =
          (err as { details?: { stage?: unknown } }).details?.stage === "redirect" ? "redirect" : "preflight";

        metrics.ssrfBlocks.inc({ stage });
      }

      log.warn(
        {
          destination: safeOrigin(target.destinationUrl),
          category: classified.category,
          err: { name: (err as Error).name, message: (err as Error).message },
        },
        "delivery attempt errored",
      );
    }

    const latencyMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);

    metrics.deliveryAttempts.inc({ outcome: classified.outcome });

    if (classified.outcome !== DeliveryOutcome.Success) {
      metrics.deliveryFailures.inc({ category: classified.category ?? classified.outcome });
    }

    metrics.outboundDuration.observe({ outcome: classified.outcome }, latencyMs / MS_PER_SECOND);

    // A send() that already succeeded must never be retried on account of a
    // bookkeeping failure below: if createDeliveryAttempt throws here and we
    // let it propagate, BullMQ treats the job as failed and retries it,
    // resending the webhook to the target a second time. So this write is
    // best-effort like its neighbors (updateEventStatus above/below), and a
    // failure is logged rather than rethrown.
    const failed = classified.outcome !== DeliveryOutcome.Success;
    let attemptRecord: { id: string } | null = null;

    try {
      attemptRecord = await storage.createDeliveryAttempt({
        tenantId: event.tenantId,
        eventId: event.id,
        targetId: target.id,
        attemptNumber: attempt,
        httpStatus: response?.statusCode ?? null,
        outcome: classified.outcome,
        latencyMs,
        errorCategory: classified.category,
        errorCode: failed ? attemptErrorCode(response, sendError) : null,
        responseHeaders: failed && response ? sanitizeResponseHeaders(response.headers) : null,
        responseBody: failed && response ? truncateResponseBody(response.body) : null,
        isReplay,
        outboxRecordId: job.data.outboxRecordId,
        requestBytes: body.length,
      });
    } catch (err) {
      log.error(
        { err: { message: (err as Error).message } },
        "failed to record delivery attempt after send completed; not retrying to avoid a duplicate webhook",
      );
    }

    await this.deps.realtime.publish({
      type: "delivery.attempted",
      tenantId: event.tenantId,
      eventId: event.id,
      targetId: target.id,
      attemptNumber: attempt,
      outcome: classified.outcome,
      httpStatus: response?.statusCode ?? null,
      latencyMs,
      at: new Date().toISOString(),
    });

    log.info(
      {
        destination: safeOrigin(target.destinationUrl),
        outcome: classified.outcome,
        category: classified.category,
        httpStatus: response?.statusCode ?? null,
        durationMs: latencyMs,
        deliveryAttemptId: attemptRecord?.id ?? null,
      },
      "delivery attempt completed",
    );

    // Only target-health signals feed the breaker. Any non-retryable HTTP
    // response (2xx, or a 4xx such as 400/404) proves the target is up and
    // answering; retryable failures (5xx/timeouts/connection errors) count
    // against it; an SSRF block says nothing about the target's health.
    if (response && !classified.retryable) {
      await this.recordBreaker(target, event, "success", log);
    } else if (classified.retryable) {
      await this.recordBreaker(target, event, "failure", log);
    }

    if (classified.outcome === DeliveryOutcome.Success) {
      await this.bestEffort(() => storage.updateEventStatus(event.id, EventProcessingStatus.Delivered), log);

      await this.deps.realtime.publish({
        type: "event.delivered",
        tenantId: event.tenantId,
        eventId: event.id,
        targetId: target.id,
        at: new Date().toISOString(),
      });

      metrics.workerJobs.inc({ job_name: job.name, result: "delivered" });

      return { result: EventProcessingStatus.Delivered, attempt, httpStatus: response!.statusCode };
    }

    const retryPolicy = effectiveRetryPolicy(config, target);

    if (classified.retryable && attempt < retryPolicy.maxAttempts) {
      const delay = computeBackoffMs(attempt, retryPolicy, this.deps.random);

      metrics.deliveryRetries.inc();
      await job.updateData({ ...job.data, attempt: attempt + 1 });

      return this.defer(job, token, delay, `retry ${attempt + 1}/${retryPolicy.maxAttempts}`, log);
    }

    const reason = classified.retryable
      ? "retries_exhausted"
      : `permanent_failure:${classified.category ?? classified.outcome}`;

    await this.deadLetter(event, target, attempt, reason, classified.category, attemptRecord?.id ?? null, log);
    metrics.workerJobs.inc({ job_name: job.name, result: "dead_lettered" });

    return { result: EventProcessingStatus.DeadLettered, attempt, reason };
  }

  /**
   * Called when BullMQ gives up on a job because *processing* kept failing
   * (e.g. storage unavailable, or the job stalled too often after worker
   * crashes). Records a DLQ entry when possible so the event stays visible
   * and replayable; if storage is still down, the job remains in BullMQ's
   * failed set (retained per queue retention) and is visible in queue metrics.
   */
  async onProcessingExhausted(job: Job<DeliveryJobData, unknown, JobName>, err: Error): Promise<void> {
    const log = this.deps.logger.child({ jobId: job.id, eventId: job.data.eventId, targetId: job.data.targetId });

    log.error({ err: { name: err.name, message: err.message } }, "job failed permanently during processing");

    try {
      const [event, target] = await Promise.all([
        this.deps.storage.getEvent(job.data.eventId),
        this.deps.storage.getDeliveryTarget(job.data.targetId),
      ]);

      if (event && target) {
        await this.deadLetter(event, target, job.data.attempt ?? 1, "processing_error", "unknown", null, log);
      }
    } catch (dlqErr) {
      this.deps.metrics.infrastructureErrors.inc({ component: "database" });

      log.error(
        { err: { message: (dlqErr as Error).message } },
        "could not record DLQ entry; job remains in BullMQ failed set",
      );
    }
  }

  private buildHeaders(event: EventRecord, target: DeliveryTarget, attempt: number): Record<string, string> {
    const custom = target.headersCiphertext
      ? (JSON.parse(this.deps.encryption.decrypt(target.headersCiphertext).toString("utf8")) as Record<string, string>)
      : {};

    return {
      ...custom,
      [HttpHeader.ContentType]: event.payloadMetadata.contentType ?? MediaType.OctetStream,
      [HttpHeader.UserAgent]: USER_AGENT,
      // At-least-once delivery: consumers dedupe on this stable id.
      [HttpHeader.IdempotencyKey]: event.id,
      [HttpHeader.XPulsehookEventId]: event.id,
      [HttpHeader.XPulsehookEventType]: event.eventType,
      [HttpHeader.XPulsehookProvider]: event.provider,
      [HttpHeader.XPulsehookDeliveryAttempt]: String(attempt),
    };
  }

  private async deadLetter(
    event: EventRecord,
    target: DeliveryTarget,
    attempt: number,
    reason: string,
    category: string | null,
    lastAttemptId: string | null,
    log: Logger,
  ): Promise<void> {
    await this.deps.storage.createDeadLetterEvent({
      tenantId: event.tenantId,
      eventId: event.id,
      targetId: target.id,
      reason,
      attemptCount: attempt,
      lastErrorCategory: category,
      lastAttemptId,
    });

    await this.bestEffort(() => this.deps.storage.updateEventStatus(event.id, EventProcessingStatus.DeadLettered), log);
    this.deps.metrics.dlqEvents.inc({ reason: reason.split(":")[0]! });

    await this.deps.realtime.publish({
      type: "event.dead_lettered",
      tenantId: event.tenantId,
      eventId: event.id,
      targetId: target.id,
      reason,
      at: new Date().toISOString(),
    });

    log.warn({ reason, attempts: attempt }, "delivery dead-lettered");
  }

  private async recordBreaker(
    target: DeliveryTarget,
    event: EventRecord,
    kind: "success" | "failure",
    log: Logger,
  ): Promise<void> {
    try {
      const transition =
        kind === "success"
          ? await this.deps.circuitBreaker.recordSuccess(target.id)
          : await this.deps.circuitBreaker.recordFailure(target.id);

      if (transition.previous !== transition.current) {
        await this.bestEffort(() => this.deps.storage.updateCircuitBreakerSnapshot(target.id, transition.current), log);
      }

      if (transition.opened) {
        this.deps.metrics.circuitBreakerOpens.inc();
        log.warn({ destination: safeOrigin(target.destinationUrl) }, "circuit breaker opened for target");

        await this.deps.realtime.publish({
          type: "circuit.opened",
          tenantId: event.tenantId,
          targetId: target.id,
          at: new Date().toISOString(),
        });
      }
    } catch (err) {
      // Breaker bookkeeping must not turn a completed delivery into a failed job.
      this.deps.metrics.infrastructureErrors.inc({ component: "redis" });
      log.warn({ err: { message: (err as Error).message } }, "circuit breaker update failed");
    }
  }

  private async defer(
    job: Job<DeliveryJobData, unknown, JobName>,
    token: string | undefined,
    delayMs: number,
    why: string,
    log: Logger,
  ): Promise<never> {
    log.info({ delayMs, why }, "delivery deferred");
    await job.moveToDelayed(Date.now() + delayMs, token);

    // Tells BullMQ the job was intentionally moved to the delayed set — not a failure.
    throw new DelayedError();
  }

  private async bestEffort(fn: () => Promise<unknown>, log: Logger): Promise<void> {
    try {
      await fn();
    } catch (err) {
      log.warn({ err: { message: (err as Error).message } }, "non-critical status update failed");
    }
  }
}
