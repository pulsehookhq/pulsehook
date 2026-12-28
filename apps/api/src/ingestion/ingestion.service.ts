import { Inject, Injectable } from "@nestjs/common";
import type { AppConfig } from "@pulsehook/config";
import {
  AccessBlockedError,
  AuthenticationError,
  InfrastructureError,
  NotFoundError,
  PayloadTooLargeError,
  RateLimitError,
  StorageRepository,
  ValidationError,
  isDomainError,
  type OrganizationPolicy,
  TenantStatus,
  ErrorCode,
  type PlatformServices,
  type QuotaHold,
  HttpHeader,
  OrganizationBlockReason,
} from "@pulsehook/core";
import { hashSha256Hex } from "@pulsehook/crypto-rust";
import type { IngestionStage, Logger, PulseHookMetrics } from "@pulsehook/observability";
import type {
  IdempotencyStore,
  OutboxPublisher,
  RealtimeBus,
  RedisRateLimiter,
  TokenBucketConfig,
} from "@pulsehook/queue";
import type { EnvelopeEncryptionService, WebhookVerifierRegistry } from "@pulsehook/security";
import {
  APP_CONFIG,
  ENCRYPTION,
  IDEMPOTENCY_STORE,
  LOGGER,
  METRICS,
  OUTBOX_PUBLISHER,
  PLATFORM_SERVICES,
  RATE_LIMITER,
  REALTIME_BUS,
  VERIFIERS,
  SOURCE_CACHE,
} from "../tokens";
import { SourceLookupCache } from "./source-cache";

export interface IngestRequest {
  tenantId: string;
  sourceId: string | undefined;
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
  requestId: string | undefined;
}

export type IngestResult =
  | { status: "accepted"; eventId: string; queuedDeliveries: number }
  | { status: "duplicate"; eventId: string | null }
  | { status: "ignored"; reason: string };

const IDEMPOTENCY_HEADER = HttpHeader.IdempotencyKey;
const MAX_CLIENT_IDEMPOTENCY_KEY_LENGTH = 256;

/**
 * Ingestion pipeline (spec §6, §7, §16; ADR-018, ADR-027):
 *   organization policy (cached) → organization access → rate limit →
 *   payload limit → quota pre-check →
 *   source lookup → signature verification → idempotency acquire (Redis
 *   SET NX EX) → quota reservation → encrypt → hash → event + outbox in ONE
 *   storage transaction → fast-path enqueue. The stored event is the fact
 *   an extension meters from (ADR-027); nothing here writes usage.
 * Delivery never happens in this request, and nothing here calls an
 * external service or runs an analytics query.
 *
 * The quota is reserved only after the signature is verified and the
 * idempotency key acquired, so forged requests and duplicates never consume
 * it; a reservation whose event is not persisted is given back.
 *
 * Semantics: at-least-once processing with idempotent ingestion and
 * retryable delivery (ADR-017). A duplicate within the idempotency window —
 * detected by Redis or, if the Redis key is gone, by the database unique
 * index — returns the original event id instead of creating a second event,
 * so it is never a second fact.
 */
@Injectable()
export class IngestionService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(IDEMPOTENCY_STORE) private readonly idempotency: IdempotencyStore,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RedisRateLimiter,
    @Inject(OUTBOX_PUBLISHER) private readonly outbox: OutboxPublisher,
    @Inject(REALTIME_BUS) private readonly realtime: RealtimeBus,
    @Inject(ENCRYPTION) private readonly encryption: EnvelopeEncryptionService,
    @Inject(VERIFIERS) private readonly verifiers: WebhookVerifierRegistry,
    @Inject(METRICS) private readonly metrics: PulseHookMetrics,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(PLATFORM_SERVICES) private readonly platform: PlatformServices,
    @Inject(SOURCE_CACHE) private readonly sourceCache: SourceLookupCache,
  ) {}

  async ingest(req: IngestRequest): Promise<IngestResult> {
    const log = this.logger.child({ requestId: req.requestId, tenantId: req.tenantId, sourceId: req.sourceId });

    // One in-memory lookup in the common case (ADR-018): the organization's
    // limits are compiled into its policy, never looked up here.
    const policy = await this.stage("policy", () => this.platform.policy.get(req.tenantId));

    if (!policy || policy.organizationStatus === TenantStatus.Deleted) throw new NotFoundError("Unknown tenant");

    this.enforceAccess(policy);
    await this.enforceRateLimit(req.tenantId, policy);

    if (policy.payloadMaxBytes !== null && req.rawBody.length > policy.payloadMaxBytes) {
      throw new PayloadTooLargeError(`Payload exceeds the organization's limit of ${policy.payloadMaxBytes} bytes`);
    }

    await this.platform.quota?.precheck(policy);

    if (!req.sourceId) {
      throw new ValidationError('Query parameter "source" (webhook source id) is required');
    }

    const sourceId = req.sourceId;
    const tenant = { id: policy.organizationId };

    const { source, secretRecord } = await this.stage("lookup", async () => {
      // Active sources only are cached, and the tenant check applies to a cached entry exactly as to a fresh one.
      const cached = this.sourceCache.get(sourceId);

      if (cached && cached.source.tenantId === tenant.id) return cached;

      const sourceRecord = await this.storage.getWebhookSource(sourceId);

      if (!sourceRecord || sourceRecord.tenantId !== tenant.id || !sourceRecord.active) {
        throw new NotFoundError("Unknown or inactive webhook source");
      }

      const secretRow = await this.storage.getWebhookSourceSecret(sourceRecord.id);

      if (!secretRow) throw new NotFoundError("Unknown or inactive webhook source");

      const fresh = { source: sourceRecord, secretRecord: secretRow };

      this.sourceCache.set(sourceId, fresh);

      return fresh;
    });

    const provider = source.provider;

    const verification = await this.stage("verify", async () => {
      const secret = this.encryption.decrypt(secretRecord.secretCiphertext);

      try {
        return await this.verifiers.verify({ provider, rawBody: req.rawBody, headers: req.headers, secret });
      } finally {
        secret.fill(0);
      }
    });

    if (!verification.valid) {
      this.metrics.webhookVerificationFailures.inc({ provider });
      this.metrics.webhooksIngested.inc({ provider, outcome: "rejected" });
      log.warn({ provider, reason: verification.reason }, "webhook signature verification failed");

      throw new AuthenticationError("Webhook signature verification failed");
    }

    const eventType = verification.eventType ?? "unknown";

    if (source.allowedEventTypes && !source.allowedEventTypes.includes(eventType)) {
      this.metrics.webhooksIngested.inc({ provider, outcome: "ignored" });

      return { status: "ignored", reason: `event type "${eventType}" is not allowed for this source` };
    }

    const idempotencyKey = await this.deriveIdempotencyKey(source.id, req, verification.externalEventId);
    const ttl = this.config.idempotency.ttlSeconds;

    const acquired = await this.stage("idempotency", () => this.idempotency.acquire(tenant.id, idempotencyKey, ttl));

    if (acquired.status === "duplicate") {
      this.metrics.idempotencyHits.inc({ provider });
      this.metrics.webhooksIngested.inc({ provider, outcome: "duplicate" });

      const existing =
        acquired.existingValue && acquired.existingValue !== "accepted"
          ? acquired.existingValue
          : ((await this.storage.getEventByIdempotencyKey(tenant.id, idempotencyKey))?.id ?? null);

      await this.realtime.publish({
        type: "event.duplicate",
        tenantId: tenant.id,
        eventId: existing,
        provider,
        at: new Date().toISOString(),
      });

      return { status: "duplicate", eventId: existing };
    }

    let hold: QuotaHold | null;

    try {
      hold = (await this.stage("quota", async () => this.platform.quota?.reserve(policy))) ?? null;
    } catch (err) {
      // Over quota: this request consumed nothing, so its key must not block a later retry.
      await this.idempotency.release(tenant.id, idempotencyKey);

      throw err;
    }

    let created: Awaited<ReturnType<StorageRepository["createEventWithOutbox"]>>;

    try {
      const { payloadCiphertext, payloadHash } = await this.stage("encrypt", async () => ({
        payloadCiphertext: this.encryption.encrypt(req.rawBody),
        payloadHash: await hashSha256Hex(req.rawBody),
      }));

      created = await this.stage("persist", () =>
        this.storage.createEventWithOutbox({
          tenantId: tenant.id,
          projectId: source.projectId,
          environmentId: source.environmentId,
          webhookSourceId: source.id,
          provider,
          eventType,
          externalEventId: verification.externalEventId,
          idempotencyKey,
          payloadCiphertext,
          payloadMetadata: {
            contentType: headerValue(req.headers[HttpHeader.ContentType]),
            sizeBytes: req.rawBody.length,
            headerNames: Object.keys(req.headers)
              .map((h) => h.toLowerCase())
              .sort(),
          },
          payloadHash,
        }),
      );
    } catch (err) {
      // Nothing was durably stored: free the key so the provider's retry is
      // processed instead of being rejected as a duplicate for the whole TTL,
      // and give the quota reservation back. Both releases run independently
      // (allSettled, not sequential awaits) so a Redis blip on one doesn't
      // skip the other and leak the quota hold, and a release failure is
      // logged rather than thrown, so it can never mask `err` below.
      const releases = await Promise.allSettled([
        this.idempotency.release(tenant.id, idempotencyKey),
        this.platform.quota?.release(hold),
      ]);

      for (const result of releases) {
        if (result.status === "rejected") {
          log.error(
            { err: { message: (result.reason as Error).message } },
            "compensating cleanup failed after event persistence error",
          );
        }
      }

      this.metrics.infrastructureErrors.inc({ component: "database" });

      if (isDomainError(err)) throw err;

      log.error({ err: { message: (err as Error).message } }, "event persistence failed");

      throw new InfrastructureError("Event could not be persisted");
    }

    if (created === null) {
      await this.platform.quota?.release(hold);
      // Redis key had expired/been evicted but the DB unique index caught the
      // duplicate: the durable backstop for idempotency.
      const existing = await this.storage.getEventByIdempotencyKey(tenant.id, idempotencyKey);

      if (existing) await this.attachQuietly(tenant.id, idempotencyKey, existing.id, ttl, log);

      this.metrics.idempotencyHits.inc({ provider });
      this.metrics.webhooksIngested.inc({ provider, outcome: "duplicate" });

      return { status: "duplicate", eventId: existing?.id ?? null };
    }

    const { event, outboxRecords } = created;

    await this.attachQuietly(tenant.id, idempotencyKey, event.id, ttl, log);

    // Enqueue, then settle the outbox rows and the event status in one transaction (one commit, not two).
    const { published } = await this.stage("enqueue", () => this.outbox.publishFastPath(event.id, outboxRecords));

    this.metrics.webhooksIngested.inc({ provider, outcome: "accepted" });

    log.info(
      { eventId: event.id, provider, eventType, deliveries: outboxRecords.length, published },
      "webhook accepted",
    );

    await this.realtime.publish({
      type: "event.received",
      tenantId: tenant.id,
      eventId: event.id,
      provider,
      eventType,
      at: new Date().toISOString(),
    });

    return { status: "accepted", eventId: event.id, queuedDeliveries: outboxRecords.length };
  }

  /**
   * Preference order: explicit Idempotency-Key header → provider event id →
   * SHA-256 of the raw body. Namespaced by source so two sources of one
   * tenant can't collide. The body-hash fallback means two byte-identical
   * deliveries from a provider without event ids are treated as one event
   * within the TTL — the documented trade-off for providers that give us
   * nothing better.
   */
  private async deriveIdempotencyKey(
    sourceId: string,
    req: IngestRequest,
    externalEventId: string | null,
  ): Promise<string> {
    const clientKey = headerValue(req.headers[IDEMPOTENCY_HEADER]);

    if (clientKey) {
      if (clientKey.length > MAX_CLIENT_IDEMPOTENCY_KEY_LENGTH) {
        throw new ValidationError(`Idempotency-Key must be at most ${MAX_CLIENT_IDEMPOTENCY_KEY_LENGTH} characters`);
      }

      return `${sourceId}:key:${clientKey}`;
    }

    if (externalEventId) return `${sourceId}:ext:${externalEventId}`;

    return `${sourceId}:body:${await hashSha256Hex(req.rawBody)}`;
  }

  /** Per-stage latency (pulsehook_ingestion_stage_duration_seconds); errors are timed too, then rethrown. */
  private async stage<T>(name: IngestionStage, fn: () => Promise<T>): Promise<T> {
    const start = process.hrtime.bigint();

    try {
      return await fn();
    } finally {
      this.metrics.ingestionStageDuration.observe({ stage: name }, Number(process.hrtime.bigint() - start) / 1e9);
    }
  }

  /** A suspended or deleted organization, or a block its limits provider decided, stops new webhooks. */
  private enforceAccess(policy: OrganizationPolicy): void {
    if (policy.ingest.allowed) return;

    if (policy.ingest.reason === OrganizationBlockReason.Deleted) throw new NotFoundError("Unknown tenant");

    const response = policy.ingest.response;

    if (response) throw new AccessBlockedError(response.code, response.message, response.httpStatus);

    throw new AccessBlockedError(ErrorCode.OrganizationSuspended, "The organization is suspended");
  }

  /** Rate limit is the organization's ingest rate (events/second, burst), or the platform default when it has none. */
  private async enforceRateLimit(tenantId: string, policy: OrganizationPolicy): Promise<void> {
    const bucket: TokenBucketConfig = policy.ingestRate
      ? { capacity: policy.ingestRate.burst, refillPerSec: policy.ingestRate.perSec }
      : this.config.rateLimit.ingest;

    const decision = await this.rateLimiter.consume("ingest", tenantId, bucket);

    if (decision.degraded) this.metrics.rateLimiterDegraded.inc({ scope: "ingest" });

    if (!decision.allowed) {
      this.metrics.rateLimitRejections.inc({ scope: "ingest" });

      throw new RateLimitError("Ingestion rate limit exceeded for tenant", decision.retryAfterMs);
    }
  }

  private async attachQuietly(tenantId: string, key: string, eventId: string, ttl: number, log: Logger): Promise<void> {
    try {
      await this.idempotency.attachEventId(tenantId, key, eventId, ttl);
    } catch (err) {
      // The event is durably stored; losing the id annotation only affects
      // what a later duplicate response can report, not correctness.
      log.warn(
        { eventId, err: { message: (err as Error).message } },
        "could not annotate idempotency key with event id",
      );
    }
  }
}

function headerValue(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;

  return Array.isArray(value) ? (value[0] ?? null) : value;
}
