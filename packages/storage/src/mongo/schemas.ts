import { Schema, Types, type Connection, type Model } from "mongoose";
import {
  TenantStatus,
  valuesOf,
  CircuitBreakerState,
  EventProcessingStatus,
  DeliveryOrigin,
  OutboxStatus,
  DeliveryOutcome,
  AuditActorType,
  EnvironmentType,
} from "@pulsehook/core";

/**
 * Explicit Mongoose schemas for the MongoDB adapter (spec §4.3). These
 * document shapes are private to packages/storage/src/mongo — the repository
 * maps every `.lean()` result to a domain type before returning it, so no
 * Mongoose type ever crosses the StorageRepository boundary.
 */

/**
 * String `_id`s from ObjectId hex: time-ordered and monotonic within a
 * process, so the `_id` tiebreak in `createdAt desc, _id desc` ordering
 * reflects insertion order when two rows share a millisecond (the same role
 * cuid ids play in the Postgres adapter). A random UUID would make that
 * tiebreak arbitrary.
 */
export function newId(): string {
  return new Types.ObjectId().toHexString();
}

export interface EnvelopeDoc {
  version: 1;
  algorithm: "AES-256-GCM";
  keyId: string;
  iv: string;
  ciphertext: string;
  authTag: string;
}

export interface TenantDoc {
  _id: string;
  name: string;
  /** Absent on documents created before slugs existed; the unique index only covers string values. */
  slug?: string | null;
  status: TenantStatus;
  statusReason?: string | null;
  /** Bumped by every membership change so concurrent changes conflict and retry (last-owner rule). */
  membershipVersion?: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface WebhookSourceDoc {
  _id: string;
  tenantId: string;
  projectId?: string | null;
  environmentId?: string | null;
  provider: string;
  name: string;
  active: boolean;
  allowedEventTypes: string[];
  secretCiphertext: EnvelopeDoc;
  createdAt: Date;
  updatedAt: Date;
}

export interface RetryPolicyOverrideDoc {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterFactor?: number;
}

export interface DeliveryTargetDoc {
  _id: string;
  tenantId: string;
  projectId?: string | null;
  environmentId?: string | null;
  name: string;
  destinationUrl: string;
  active: boolean;
  timeoutMs: number;
  rateLimitPerSec?: number | null;
  retryPolicyOverride: RetryPolicyOverrideDoc | null;
  headersCiphertext: EnvelopeDoc | null;
  circuitBreakerState: CircuitBreakerState | null;
  circuitBreakerUpdatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EventDoc {
  _id: string;
  tenantId: string;
  projectId?: string | null;
  environmentId?: string | null;
  webhookSourceId: string;
  provider: string;
  eventType: string;
  externalEventId: string | null;
  idempotencyKey: string;
  payloadCiphertext: EnvelopeDoc;
  payloadMetadata: { contentType: string | null; sizeBytes: number; headerNames: string[] };
  payloadHash: string;
  status: EventProcessingStatus;
  receivedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface OutboxDoc {
  _id: string;
  eventId: string;
  targetId: string;
  origin: DeliveryOrigin;
  status: OutboxStatus;
  attempts: number;
  lastError: string | null;
  createdAt: Date;
  publishedAt: Date | null;
  /** Set by fetchPendingOutboxBatch's atomic claim; see the Postgres schema for the full rationale. */
  claimedAt: Date | null;
}

export interface DeliveryAttemptDoc {
  _id: string;
  tenantId?: string | null;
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
  outboxRecordId?: string | null;
  requestBytes?: number | null;
  createdAt: Date;
}

export interface DeadLetterDoc {
  _id: string;
  tenantId: string;
  eventId: string;
  targetId: string;
  reason: string;
  attemptCount: number;
  lastErrorCategory: string | null;
  lastAttemptId: string | null;
  createdAt: Date;
}

export interface ReplayDoc {
  _id: string;
  originalEventId: string;
  targetId: string;
  initiatedBy: string;
  createdOutboxRecordId: string;
  createdAt: Date;
}

const idField = { type: String, default: newId };
const withUpdatedAt = { versionKey: false as const, timestamps: true };
const createdOnly = { versionKey: false as const, timestamps: { createdAt: true, updatedAt: false } };

const envelopeSchema = new Schema<EnvelopeDoc>(
  {
    version: { type: Number, required: true, enum: [1] },
    algorithm: { type: String, required: true, enum: ["AES-256-GCM"] },
    keyId: { type: String, required: true },
    iv: { type: String, required: true },
    ciphertext: { type: String, required: true },
    authTag: { type: String, required: true },
  },
  { _id: false },
);

const retryPolicyOverrideSchema = new Schema<RetryPolicyOverrideDoc>(
  {
    maxAttempts: { type: Number },
    baseDelayMs: { type: Number },
    maxDelayMs: { type: Number },
    jitterFactor: { type: Number },
  },
  { _id: false },
);

const payloadMetadataSchema = new Schema<EventDoc["payloadMetadata"]>(
  {
    contentType: { type: String, default: null },
    sizeBytes: { type: Number, required: true },
    headerNames: { type: [String], default: [] },
  },
  { _id: false },
);

const tenantSchema = new Schema<TenantDoc>(
  {
    _id: idField,
    name: { type: String, required: true },
    slug: { type: String },
    status: { type: String, enum: valuesOf(TenantStatus), default: TenantStatus.Active, required: true },
    statusReason: { type: String, default: null },
    membershipVersion: { type: Number, default: 0 },
  },
  withUpdatedAt,
);

tenantSchema.index({ createdAt: -1, _id: -1 });
// Mirrors the Postgres unique slug; documents from before slugs existed have none.
tenantSchema.index({ slug: 1 }, { unique: true, partialFilterExpression: { slug: { $type: "string" } } });

const webhookSourceSchema = new Schema<WebhookSourceDoc>(
  {
    _id: idField,
    tenantId: { type: String, required: true },
    projectId: { type: String, default: null },
    environmentId: { type: String, default: null },
    provider: { type: String, required: true },
    name: { type: String, required: true },
    active: { type: Boolean, default: true, required: true },
    allowedEventTypes: { type: [String], default: [] },
    secretCiphertext: { type: envelopeSchema, required: true },
  },
  withUpdatedAt,
);

webhookSourceSchema.index({ tenantId: 1, createdAt: -1, _id: -1 });
webhookSourceSchema.index({ tenantId: 1, environmentId: 1 });

const deliveryTargetSchema = new Schema<DeliveryTargetDoc>(
  {
    _id: idField,
    tenantId: { type: String, required: true },
    projectId: { type: String, default: null },
    environmentId: { type: String, default: null },
    name: { type: String, required: true },
    destinationUrl: { type: String, required: true },
    active: { type: Boolean, default: true, required: true },
    timeoutMs: { type: Number, default: 15_000, required: true },
    rateLimitPerSec: { type: Number, default: null },
    retryPolicyOverride: { type: retryPolicyOverrideSchema, default: null },
    headersCiphertext: { type: envelopeSchema, default: null },
    circuitBreakerState: { type: String, enum: valuesOf(CircuitBreakerState), default: null },
    circuitBreakerUpdatedAt: { type: Date, default: null },
  },
  withUpdatedAt,
);

deliveryTargetSchema.index({ tenantId: 1, active: 1 });
deliveryTargetSchema.index({ tenantId: 1, createdAt: -1, _id: -1 });
deliveryTargetSchema.index({ tenantId: 1, environmentId: 1, active: 1 });

const eventSchema = new Schema<EventDoc>(
  {
    _id: idField,
    tenantId: { type: String, required: true },
    projectId: { type: String, default: null },
    environmentId: { type: String, default: null },
    webhookSourceId: { type: String, required: true },
    provider: { type: String, required: true },
    eventType: { type: String, required: true },
    externalEventId: { type: String, default: null },
    idempotencyKey: { type: String, required: true },
    payloadCiphertext: { type: envelopeSchema, required: true },
    payloadMetadata: { type: payloadMetadataSchema, required: true },
    payloadHash: { type: String, required: true },
    status: {
      type: String,
      enum: valuesOf(EventProcessingStatus),
      default: EventProcessingStatus.Received,
      required: true,
    },
    receivedAt: { type: Date, required: true },
  },
  withUpdatedAt,
);

// Durable backstop for idempotent ingestion, mirroring the Postgres
// @@unique([tenantId, idempotencyKey]).
eventSchema.index({ tenantId: 1, idempotencyKey: 1 }, { unique: true, name: "uniq_tenant_idempotency_key" });
eventSchema.index({ tenantId: 1, createdAt: -1, _id: -1 });
eventSchema.index({ tenantId: 1, status: 1 });
eventSchema.index({ tenantId: 1, environmentId: 1, createdAt: -1 });
eventSchema.index({ createdAt: 1, _id: 1 });

const outboxSchema = new Schema<OutboxDoc>(
  {
    _id: idField,
    eventId: { type: String, required: true },
    targetId: { type: String, required: true },
    origin: { type: String, enum: valuesOf(DeliveryOrigin), default: DeliveryOrigin.Ingest, required: true },
    status: { type: String, enum: valuesOf(OutboxStatus), default: OutboxStatus.Pending, required: true },
    attempts: { type: Number, default: 0, required: true },
    lastError: { type: String, default: null },
    publishedAt: { type: Date, default: null },
    claimedAt: { type: Date, default: null },
  },
  createdOnly,
);

outboxSchema.index({ status: 1, createdAt: 1, _id: 1 });
outboxSchema.index({ eventId: 1 });

const deliveryAttemptSchema = new Schema<DeliveryAttemptDoc>(
  {
    _id: idField,
    tenantId: { type: String, default: null },
    eventId: { type: String, required: true },
    targetId: { type: String, required: true },
    attemptNumber: { type: Number, required: true },
    httpStatus: { type: Number, default: null },
    outcome: {
      type: String,
      enum: valuesOf(DeliveryOutcome),
      required: true,
    },
    latencyMs: { type: Number, required: true },
    errorCategory: { type: String, default: null },
    errorCode: { type: String, default: null },
    responseHeaders: { type: Schema.Types.Mixed, default: null },
    responseBody: { type: String, default: null },
    isReplay: { type: Boolean, default: false, required: true },
    outboxRecordId: { type: String, default: null },
    requestBytes: { type: Number, default: null },
  },
  createdOnly,
);

deliveryAttemptSchema.index({ eventId: 1, createdAt: -1, _id: -1 });
deliveryAttemptSchema.index({ eventId: 1, targetId: 1 });
deliveryAttemptSchema.index({ tenantId: 1, createdAt: -1, _id: -1 });
deliveryAttemptSchema.index({ createdAt: 1, _id: 1 });

const deadLetterSchema = new Schema<DeadLetterDoc>(
  {
    _id: idField,
    tenantId: { type: String, required: true },
    eventId: { type: String, required: true },
    targetId: { type: String, required: true },
    reason: { type: String, required: true },
    attemptCount: { type: Number, required: true },
    lastErrorCategory: { type: String, default: null },
    lastAttemptId: { type: String, default: null },
  },
  createdOnly,
);

deadLetterSchema.index({ tenantId: 1, createdAt: -1, _id: -1 });

const replaySchema = new Schema<ReplayDoc>(
  {
    _id: idField,
    originalEventId: { type: String, required: true },
    targetId: { type: String, required: true },
    initiatedBy: { type: String, required: true },
    createdOutboxRecordId: { type: String, required: true },
  },
  createdOnly,
);

replaySchema.index({ originalEventId: 1 });

// ---------------------------------------------------------------------------
// Control plane (ADR-018): projects, environments, API keys, audit. Same
// collection names as the Postgres tables, same unique keys.
// ---------------------------------------------------------------------------

export interface ProjectDoc {
  _id: string;
  organizationId: string;
  name: string;
  slug: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface EnvironmentDoc {
  _id: string;
  organizationId: string;
  projectId: string;
  name: string;
  slug: string;
  type: EnvironmentType;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiKeyDoc {
  _id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: string[];
  createdByUserId: string | null;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface AuditLogDoc {
  _id: string;
  organizationId: string | null;
  actorType: AuditActorType;
  actorId: string | null;
  actorLabel: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  ipAddress: string | null;
  requestId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
}

const nullableString = { type: String, default: null };
const nullableDate = { type: Date, default: null };

const projectSchema = new Schema<ProjectDoc>(
  {
    _id: idField,
    organizationId: { type: String, required: true },
    name: { type: String, required: true },
    slug: { type: String, required: true },
  },
  withUpdatedAt,
);

projectSchema.index({ organizationId: 1, slug: 1 }, { unique: true });

const environmentSchema = new Schema<EnvironmentDoc>(
  {
    _id: idField,
    organizationId: { type: String, required: true },
    projectId: { type: String, required: true },
    name: { type: String, required: true },
    slug: { type: String, required: true },
    type: { type: String, enum: valuesOf(EnvironmentType), required: true },
  },
  withUpdatedAt,
);

environmentSchema.index({ projectId: 1, slug: 1 }, { unique: true });
environmentSchema.index({ organizationId: 1 });

const apiKeySchema = new Schema<ApiKeyDoc>(
  {
    _id: idField,
    organizationId: { type: String, required: true },
    projectId: nullableString,
    name: { type: String, required: true },
    keyPrefix: { type: String, required: true },
    keyHash: { type: String, required: true },
    scopes: { type: [String], default: [] },
    createdByUserId: nullableString,
    lastUsedAt: nullableDate,
    expiresAt: nullableDate,
    revokedAt: nullableDate,
  },
  createdOnly,
);

apiKeySchema.index({ keyPrefix: 1 }, { unique: true });
apiKeySchema.index({ organizationId: 1, createdAt: -1, _id: -1 });

const auditLogSchema = new Schema<AuditLogDoc>(
  {
    _id: idField,
    organizationId: nullableString,
    actorType: { type: String, enum: valuesOf(AuditActorType), required: true },
    actorId: nullableString,
    actorLabel: { type: String, required: true },
    action: { type: String, required: true },
    resourceType: { type: String, required: true },
    resourceId: nullableString,
    ipAddress: nullableString,
    requestId: nullableString,
    metadata: { type: Schema.Types.Mixed, default: null },
  },
  createdOnly,
);

auditLogSchema.index({ organizationId: 1, createdAt: -1, _id: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });
auditLogSchema.index({ createdAt: -1, _id: -1 });

export interface MongoModels {
  tenants: Model<TenantDoc>;
  webhookSources: Model<WebhookSourceDoc>;
  deliveryTargets: Model<DeliveryTargetDoc>;
  events: Model<EventDoc>;
  outbox: Model<OutboxDoc>;
  deliveryAttempts: Model<DeliveryAttemptDoc>;
  deadLetters: Model<DeadLetterDoc>;
  replays: Model<ReplayDoc>;
  projects: Model<ProjectDoc>;
  environments: Model<EnvironmentDoc>;
  apiKeys: Model<ApiKeyDoc>;
  auditLogs: Model<AuditLogDoc>;
}

/** Registers every model on a dedicated connection (never the mongoose global default). */
export function registerModels(conn: Connection): MongoModels {
  return {
    tenants: conn.model<TenantDoc>("Tenant", tenantSchema, "tenants"),
    webhookSources: conn.model<WebhookSourceDoc>("WebhookSource", webhookSourceSchema, "webhook_sources"),
    deliveryTargets: conn.model<DeliveryTargetDoc>("DeliveryTarget", deliveryTargetSchema, "delivery_targets"),
    events: conn.model<EventDoc>("Event", eventSchema, "events"),
    outbox: conn.model<OutboxDoc>("OutboxRecord", outboxSchema, "outbox_records"),
    deliveryAttempts: conn.model<DeliveryAttemptDoc>("DeliveryAttempt", deliveryAttemptSchema, "delivery_attempts"),
    deadLetters: conn.model<DeadLetterDoc>("DeadLetterEvent", deadLetterSchema, "dead_letter_events"),
    replays: conn.model<ReplayDoc>("ReplayRecord", replaySchema, "replay_records"),
    projects: conn.model<ProjectDoc>("Project", projectSchema, "projects"),
    environments: conn.model<EnvironmentDoc>("Environment", environmentSchema, "environments"),
    apiKeys: conn.model<ApiKeyDoc>("ApiKey", apiKeySchema, "api_keys"),
    auditLogs: conn.model<AuditLogDoc>("AuditLog", auditLogSchema, "audit_logs"),
  };
}
