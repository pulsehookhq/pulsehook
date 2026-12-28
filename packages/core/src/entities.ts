/**
 * Domain entities. These types are persistence-neutral: neither Prisma nor
 * Mongoose types may appear here (see docs/architecture.md ADR-007/ADR-008).
 * Storage adapters map their native records to/from these shapes.
 */

/**
 * A tenant is the data plane's name for an organization (the SaaS customer).
 * The control plane calls the same record an Organization; the data plane
 * keeps `tenantId` as the organization id everywhere (ADR-018).
 * `deleted` is a soft delete: data is kept, every surface treats the
 * organization as gone.
 */
import { type ValueOf } from "./const-enum";

export const TenantStatus = { Active: "active", Suspended: "suspended", Deleted: "deleted" } as const;

export type TenantStatus = ValueOf<typeof TenantStatus>;

export interface Tenant {
  id: string;
  name: string;
  /** URL-safe, unique handle (`/org/<slug>`). Null when the organization was created without one. */
  slug: string | null;
  status: TenantStatus;
  /** Why the organization is suspended or deleted (operator-facing). */
  statusReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type Organization = Tenant;

export type OrganizationStatus = TenantStatus;

/**
 * An inbound integration/source configuration (e.g. "our Stripe account",
 * "our GitHub org webhook"). The signing secret itself is never returned by
 * repository reads in plain form outside the verification path — see
 * `WebhookSourceRecord` vs `WebhookSourceSecret`.
 */
export interface WebhookSource {
  id: string;
  tenantId: string;
  /** Project/environment scope. Null for sources created before projects existed (organization-wide scope). */
  projectId: string | null;
  environmentId: string | null;
  provider: string;
  name: string;
  active: boolean;
  allowedEventTypes: string[] | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * The stored envelope for a source's signing secret. Decryption happens at
 * the application layer (the ingestion service, right before calling a
 * WebhookVerifier) — never inside a storage adapter — so storage adapters
 * never handle plaintext secrets and never need a crypto dependency.
 */
export interface WebhookSourceSecret {
  webhookSourceId: string;
  secretCiphertext: EncryptionEnvelope;
}

export const EventProcessingStatus = {
  Received: "received",
  Queued: "queued",
  Delivering: "delivering",
  Delivered: "delivered",
  Failed: "failed",
  DeadLettered: "dead_lettered",
} as const;

export type EventProcessingStatus = ValueOf<typeof EventProcessingStatus>;

/** Explicit AES-256-GCM envelope — never raw ciphertext alone (spec §10.1). */
export interface EncryptionEnvelope {
  version: 1;
  algorithm: "AES-256-GCM";
  keyId: string;
  iv: string; // base64
  ciphertext: string; // base64
  authTag: string; // base64
}

export interface EventPayloadMetadata {
  contentType: string | null;
  sizeBytes: number;
  headerNames: string[];
}

export interface EventRecord {
  id: string;
  tenantId: string;
  /** Copied from the source at ingestion, so listings and usage can be filtered by scope without a join. */
  projectId: string | null;
  environmentId: string | null;
  webhookSourceId: string;
  provider: string;
  eventType: string;
  externalEventId: string | null;
  idempotencyKey: string;
  payloadCiphertext: EncryptionEnvelope;
  payloadMetadata: EventPayloadMetadata;
  payloadHash: string; // hex sha-256 of plaintext, for integrity/dedup diagnostics
  status: EventProcessingStatus;
  receivedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

import type { CircuitBreakerState } from "./circuit-breaker-policy";

export interface RetryPolicyOverride {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterFactor?: number;
}

export interface DeliveryTarget {
  id: string;
  tenantId: string;
  /**
   * Project/environment scope. An event fans out only to the active targets
   * of its own environment (null matches null), so staging traffic never
   * reaches production targets.
   */
  projectId: string | null;
  environmentId: string | null;
  name: string;
  destinationUrl: string;
  active: boolean;
  timeoutMs: number;
  /** Per-target delivery rate in requests per second. Null means the platform default. */
  rateLimitPerSec: number | null;
  retryPolicyOverride: RetryPolicyOverride | null;
  /** Encrypted-at-rest custom headers (e.g. downstream auth tokens). */
  headersCiphertext: EncryptionEnvelope | null;
  /** Best-effort snapshot for dashboard display; Redis is authoritative for live worker decisions. */
  circuitBreakerSnapshot: {
    state: CircuitBreakerState;
    updatedAt: Date;
  } | null;
  createdAt: Date;
  updatedAt: Date;
}

export const DeliveryOutcome = {
  Success: "success",
  RetryableFailure: "retryable_failure",
  PermanentFailure: "permanent_failure",
  SsrfBlocked: "ssrf_blocked",
  Timeout: "timeout",
} as const;

export type DeliveryOutcome = ValueOf<typeof DeliveryOutcome>;

export interface DeliveryAttemptRecord {
  id: string;
  /** Set on every write; the stored column is nullable. */
  tenantId: string | null;
  eventId: string;
  targetId: string;
  attemptNumber: number;
  httpStatus: number | null;
  outcome: DeliveryOutcome;
  latencyMs: number;
  errorCategory: string | null;
  /** Raw machine-readable failure code (network error code or `HTTP_<status>`); null on success. */
  errorCode: string | null;
  /** Sanitized consumer response headers, recorded for failed attempts only. */
  responseHeaders: Record<string, string> | null;
  /** Consumer response body truncated to 4000 characters, recorded for failed attempts only. */
  responseBody: string | null;
  isReplay: boolean;
  /** The delivery chain (outbox row) the attempt belongs to. Set on every write; the stored column is nullable. */
  outboxRecordId: string | null;
  /** Request body bytes sent. Set on every write; the stored column is nullable. */
  requestBytes: number | null;
  createdAt: Date;
}

/**
 * Facts the gateway records, read in creation order by whoever derives
 * something from them (ADR-027): an extension that meters usage reads these
 * instead of the gateway writing usage itself.
 */
export interface EventFact {
  id: string;
  organizationId: string;
  projectId: string | null;
  environmentId: string | null;
  sourceId: string;
  payloadBytes: number;
  createdAt: Date;
}

export interface AttemptFact {
  id: string;
  organizationId: string;
  eventId: string;
  targetId: string;
  projectId: string | null;
  environmentId: string | null;
  sourceId: string;
  outboxRecordId: string | null;
  attemptNumber: number;
  outcome: DeliveryOutcome;
  /** Null when no HTTP response arrived. */
  httpStatus: number | null;
  requestBytes: number | null;
  createdAt: Date;
}

/**
 * One page of facts: rows created at or before `until`, after `after` in
 * (createdAt, id) order. A reader re-reads a short overlap behind its
 * previous `until`, because a row's `createdAt` is set before its
 * transaction commits.
 */
export interface FactsQuery {
  after: { createdAt: Date; id: string } | null;
  until: Date;
  limit: number;
}

export interface DeadLetterEventRecord {
  id: string;
  tenantId: string;
  eventId: string;
  targetId: string;
  reason: string;
  attemptCount: number;
  lastErrorCategory: string | null;
  lastAttemptId: string | null;
  createdAt: Date;
}

export const OutboxStatus = { Pending: "pending", Published: "published", Failed: "failed" } as const;

export type OutboxStatus = ValueOf<typeof OutboxStatus>;

/** Why an outbox row exists. Stored on the row so whichever publisher enqueues it (API fast path or the event.outbox-publish job) enqueues it with the same origin. */
export const DeliveryOrigin = { Ingest: "ingest", Replay: "replay", DlqReplay: "dlq-replay" } as const;

export type DeliveryOrigin = ValueOf<typeof DeliveryOrigin>;

/**
 * Transactional outbox row (spec §16). Written atomically with the event it
 * describes so a crash between "DB commit" and "BullMQ enqueue" is
 * recoverable by the event.outbox-publish job (see docs/architecture.md ADR-009).
 */
export interface OutboxRecord {
  id: string;
  eventId: string;
  targetId: string;
  origin: DeliveryOrigin;
  status: OutboxStatus;
  attempts: number;
  lastError: string | null;
  createdAt: Date;
  publishedAt: Date | null;
}

export interface ReplayRecord {
  id: string;
  originalEventId: string;
  targetId: string;
  initiatedBy: string;
  createdOutboxRecordId: string;
  createdAt: Date;
}
