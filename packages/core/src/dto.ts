import type {
  DeliveryOutcome,
  EncryptionEnvelope,
  EventPayloadMetadata,
  EventProcessingStatus,
  OutboxStatus,
  RetryPolicyOverride,
  TenantStatus,
} from "./entities";
import type { CircuitBreakerState } from "./circuit-breaker-policy";

export interface CreateTenantInput {
  name: string;
  /** Unique URL handle; adapters reject a duplicate with ConflictError. */
  slug?: string | null;
}

/**
 * `secretCiphertext` is an already-built envelope, not a plaintext secret —
 * encryption is an application-layer concern (apps/api, using
 * @pulsehook/security's EncryptionService) so the storage adapters never
 * need to depend on crypto and never see plaintext secrets in their own code.
 */
export interface CreateWebhookSourceInput {
  tenantId: string;
  projectId?: string | null;
  environmentId?: string | null;
  provider: string;
  name: string;
  secretCiphertext: EncryptionEnvelope;
  allowedEventTypes?: string[] | null;
}

export interface UpdateWebhookSourceInput {
  name?: string;
  active?: boolean;
}

export interface CreateDeliveryTargetInput {
  tenantId: string;
  projectId?: string | null;
  environmentId?: string | null;
  name: string;
  destinationUrl: string;
  timeoutMs?: number;
  rateLimitPerSec?: number | null;
  retryPolicyOverride?: RetryPolicyOverride | null;
  headersCiphertext?: EncryptionEnvelope | null;
}

export interface UpdateDeliveryTargetInput {
  name?: string;
  destinationUrl?: string;
  active?: boolean;
  timeoutMs?: number;
  rateLimitPerSec?: number | null;
  retryPolicyOverride?: RetryPolicyOverride | null;
  headersCiphertext?: EncryptionEnvelope | null;
}

/** Optional project/environment filter for tenant-scoped listings. `null` selects organization-wide (unscoped) rows. */
export interface ScopeFilter {
  projectId?: string | null;
  environmentId?: string | null;
}

/** A {@link ScopeFilter} plus an `active` filter, for resources that carry that flag (sources, targets). */
export interface ResourceScopeFilter extends ScopeFilter {
  active?: boolean;
}

/**
 * Result of creating an event: the event row plus one outbox row per active
 * delivery target at the time of ingestion, all written in a single storage
 * transaction (see docs/architecture.md ADR-009).
 */
export interface CreateEventInput {
  tenantId: string;
  projectId?: string | null;
  environmentId?: string | null;
  webhookSourceId: string;
  provider: string;
  eventType: string;
  externalEventId: string | null;
  idempotencyKey: string;
  payloadCiphertext: EncryptionEnvelope;
  payloadMetadata: EventPayloadMetadata;
  payloadHash: string;
}

export interface CreateDeliveryAttemptInput {
  tenantId: string;
  eventId: string;
  targetId: string;
  attemptNumber: number;
  httpStatus: number | null;
  outcome: DeliveryOutcome;
  latencyMs: number;
  errorCategory: string | null;
  errorCode?: string | null;
  responseHeaders?: Record<string, string> | null;
  responseBody?: string | null;
  isReplay: boolean;
  /** The delivery chain (one outbox row; a replay starts a new one); attempts in a chain are numbered from 1. */
  outboxRecordId: string;
  /** Request body bytes sent to the target. */
  requestBytes: number;
}

export interface CreateDeadLetterEventInput {
  tenantId: string;
  eventId: string;
  targetId: string;
  reason: string;
  attemptCount: number;
  lastErrorCategory: string | null;
  lastAttemptId: string | null;
}

export interface UpdateOutboxStatusInput {
  status: OutboxStatus;
  lastError?: string | null;
}

export interface UpdateCircuitBreakerSnapshotInput {
  targetId: string;
  state: CircuitBreakerState;
}

export interface FailedDeliveryQuery {
  tenantId: string;
  cursor?: string;
  limit?: number;
}

export interface EventListFilter extends ScopeFilter {
  status?: EventProcessingStatus;
}

/** Narrows the organization-wide delivery log. `targetIds` is how a project-bound caller is confined to its targets. */
export interface DeliveryLogFilter {
  outcome?: DeliveryOutcome;
  /** `failures` is every outcome except `success`. Ignored when `outcome` is set. */
  result?: "failures";
  targetId?: string;
  targetIds?: string[];
}

export interface TenantPatch {
  status?: TenantStatus;
  statusReason?: string | null;
  name?: string;
  slug?: string;
}
