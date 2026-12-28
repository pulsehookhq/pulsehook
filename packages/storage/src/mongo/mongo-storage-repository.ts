/**
 * MongoDB adapter for the domain-facing StorageRepository port (spec §4.3,
 * docs/architecture.md ADR-007/ADR-008/ADR-009).
 *
 * Transaction guarantees differ from the PostgreSQL adapter and are stated
 * here rather than papered over:
 * - PostgreSQL: `createEventWithOutbox` is a single-node ACID transaction.
 * - MongoDB: `createEventWithOutbox` is a multi-document transaction, which
 *   MongoDB only supports on a replica set (or sharded cluster). `connect()`
 *   refuses to start against a standalone server (ConfigurationError) rather
 *   than silently falling back to non-atomic writes that could persist an
 *   event without its outbox rows. A single-node replica set (`--replSet`)
 *   is sufficient for development.
 * - Idempotency backstop: a unique index on {tenantId, idempotencyKey},
 *   created in `connect()` before any write, mirrors the Postgres unique
 *   constraint. Duplicate-key errors (11000) are returned as `null`.
 * - `deleteDeliveryTarget` removes the target's outbox rows, attempts and
 *   dead letters in the same transaction, mirroring the Postgres ON DELETE
 *   CASCADE foreign keys (MongoDB has no FK cascades of its own).
 */
import mongoose, { type Connection, type Model } from "mongoose";
import {
  StorageRepository,
  ConfigurationError,
  ConflictError,
  NotFoundError,
  type Tenant,
  type WebhookSource,
  type WebhookSourceSecret,
  type DeliveryTarget,
  type EventRecord,
  type OutboxRecord,
  type DeliveryAttemptRecord,
  type DeadLetterEventRecord,
  DeliveryOrigin,
  type ReplayRecord,
  type EncryptionEnvelope,
  type RetryPolicyOverride,
  type CircuitBreakerState,
  type CreateTenantInput,
  type CreateWebhookSourceInput,
  type CreateDeliveryTargetInput,
  type UpdateDeliveryTargetInput,
  type UpdateWebhookSourceInput,
  type CreateEventInput,
  type CreateDeliveryAttemptInput,
  type CreateDeadLetterEventInput,
  type DeliveryLogFilter,
  type EventListFilter,
  type ResourceScopeFilter,
  type ScopeFilter,
  type TenantPatch,
  type CursorPage,
  type PaginatedResult,
  type AttemptFact,
  type EventFact,
  type FactsQuery,
  OutboxStatus,
  MS_PER_MINUTE,
} from "@pulsehook/core";
import {
  registerModels,
  type MongoModels,
  type EnvelopeDoc,
  type TenantDoc,
  type WebhookSourceDoc,
  type DeliveryTargetDoc,
  type EventDoc,
  type OutboxDoc,
  type DeliveryAttemptDoc,
  type DeadLetterDoc,
  type ReplayDoc,
  type RetryPolicyOverrideDoc,
} from "./schemas";
import { isDuplicateKey, seekPage } from "./seek-page";

const IDEMPOTENCY_INDEX_NAME = "uniq_tenant_idempotency_key";

// How long an outbox claim (see fetchPendingOutboxBatch) survives without
// being published or explicitly released before another poller may retry
// the row — bounds how long a crashed claimant can strand it.
const OUTBOX_CLAIM_TIMEOUT_MS = MS_PER_MINUTE;

function isIdempotencyKeyViolation(err: unknown): boolean {
  const e = err as { code?: number; keyPattern?: Record<string, unknown>; message?: string };

  if (e?.code !== 11000) return false;

  return (
    (e.keyPattern !== undefined && "idempotencyKey" in e.keyPattern && "tenantId" in e.keyPattern) ||
    (e.message ?? "").includes(IDEMPOTENCY_INDEX_NAME)
  );
}

export function mapEnvelope(doc: EnvelopeDoc): EncryptionEnvelope {
  return {
    version: 1,
    algorithm: "AES-256-GCM",
    keyId: doc.keyId,
    iv: doc.iv,
    ciphertext: doc.ciphertext,
    authTag: doc.authTag,
  };
}

function mapRetryPolicyOverride(doc: RetryPolicyOverrideDoc | null | undefined): RetryPolicyOverride | null {
  if (!doc) return null;

  const out: RetryPolicyOverride = {};

  if (doc.maxAttempts != null) out.maxAttempts = doc.maxAttempts;

  if (doc.baseDelayMs != null) out.baseDelayMs = doc.baseDelayMs;

  if (doc.maxDelayMs != null) out.maxDelayMs = doc.maxDelayMs;

  if (doc.jitterFactor != null) out.jitterFactor = doc.jitterFactor;

  return out;
}

export function mapTenant(doc: TenantDoc): Tenant {
  return {
    id: doc._id,
    name: doc.name,
    slug: doc.slug ?? null,
    status: doc.status,
    statusReason: doc.statusReason ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function mapWebhookSource(doc: WebhookSourceDoc): WebhookSource {
  return {
    id: doc._id,
    tenantId: doc.tenantId,
    projectId: doc.projectId ?? null,
    environmentId: doc.environmentId ?? null,
    provider: doc.provider,
    name: doc.name,
    active: doc.active,
    allowedEventTypes: doc.allowedEventTypes && doc.allowedEventTypes.length > 0 ? [...doc.allowedEventTypes] : null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function mapDeliveryTarget(doc: DeliveryTargetDoc): DeliveryTarget {
  return {
    id: doc._id,
    tenantId: doc.tenantId,
    projectId: doc.projectId ?? null,
    environmentId: doc.environmentId ?? null,
    name: doc.name,
    destinationUrl: doc.destinationUrl,
    active: doc.active,
    timeoutMs: doc.timeoutMs,
    rateLimitPerSec: doc.rateLimitPerSec ?? null,
    retryPolicyOverride: mapRetryPolicyOverride(doc.retryPolicyOverride),
    headersCiphertext: doc.headersCiphertext ? mapEnvelope(doc.headersCiphertext) : null,
    circuitBreakerSnapshot:
      doc.circuitBreakerState && doc.circuitBreakerUpdatedAt
        ? { state: doc.circuitBreakerState, updatedAt: doc.circuitBreakerUpdatedAt }
        : null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function mapEvent(doc: EventDoc): EventRecord {
  return {
    id: doc._id,
    tenantId: doc.tenantId,
    projectId: doc.projectId ?? null,
    environmentId: doc.environmentId ?? null,
    webhookSourceId: doc.webhookSourceId,
    provider: doc.provider,
    eventType: doc.eventType,
    externalEventId: doc.externalEventId ?? null,
    idempotencyKey: doc.idempotencyKey,
    payloadCiphertext: mapEnvelope(doc.payloadCiphertext),
    payloadMetadata: {
      contentType: doc.payloadMetadata.contentType ?? null,
      sizeBytes: doc.payloadMetadata.sizeBytes,
      headerNames: [...(doc.payloadMetadata.headerNames ?? [])],
    },
    payloadHash: doc.payloadHash,
    status: doc.status,
    receivedAt: doc.receivedAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function mapOutbox(doc: OutboxDoc): OutboxRecord {
  return {
    id: doc._id,
    eventId: doc.eventId,
    targetId: doc.targetId,
    // Rows written before the origin field existed default to "ingest".
    origin: doc.origin ?? DeliveryOrigin.Ingest,
    status: doc.status,
    attempts: doc.attempts,
    lastError: doc.lastError ?? null,
    createdAt: doc.createdAt,
    publishedAt: doc.publishedAt ?? null,
  };
}

function mapDeliveryAttempt(doc: DeliveryAttemptDoc): DeliveryAttemptRecord {
  return {
    id: doc._id,
    tenantId: doc.tenantId ?? null,
    eventId: doc.eventId,
    targetId: doc.targetId,
    attemptNumber: doc.attemptNumber,
    httpStatus: doc.httpStatus ?? null,
    outcome: doc.outcome,
    latencyMs: doc.latencyMs,
    errorCategory: doc.errorCategory ?? null,
    errorCode: doc.errorCode ?? null,
    responseHeaders: doc.responseHeaders ?? null,
    responseBody: doc.responseBody ?? null,
    isReplay: doc.isReplay,
    outboxRecordId: doc.outboxRecordId ?? null,
    requestBytes: doc.requestBytes ?? null,
    createdAt: doc.createdAt,
  };
}

/** Documents created at or before `until`, after the `(createdAt, _id)` cursor. */
function factsMatch(query: FactsQuery): Record<string, unknown> {
  const after = query.after;

  return {
    createdAt: { $lte: query.until },
    ...(after
      ? { $or: [{ createdAt: { $gt: after.createdAt } }, { createdAt: after.createdAt, _id: { $gt: after.id } }] }
      : {}),
  };
}

function mapDeadLetter(doc: DeadLetterDoc): DeadLetterEventRecord {
  return {
    id: doc._id,
    tenantId: doc.tenantId,
    eventId: doc.eventId,
    targetId: doc.targetId,
    reason: doc.reason,
    attemptCount: doc.attemptCount,
    lastErrorCategory: doc.lastErrorCategory ?? null,
    lastAttemptId: doc.lastAttemptId ?? null,
    createdAt: doc.createdAt,
  };
}

function mapReplay(doc: ReplayDoc): ReplayRecord {
  return {
    id: doc._id,
    originalEventId: doc.originalEventId,
    targetId: doc.targetId,
    initiatedBy: doc.initiatedBy,
    createdOutboxRecordId: doc.createdOutboxRecordId,
    createdAt: doc.createdAt,
  };
}

/** A scope filter as a Mongo filter fragment; `{field: null}` also matches documents that predate the field. */
export function scopeFilter(filter: ResourceScopeFilter | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  if (filter?.projectId !== undefined) out.projectId = filter.projectId;

  if (filter?.environmentId !== undefined) out.environmentId = filter.environmentId;

  if (filter?.active !== undefined) out.active = filter.active;

  return out;
}

/** Left to Mongoose's own default (100) when unset; explicit sizing matters on a horizontally-scaled fleet. */
const DEFAULT_POOL_SIZE = 10;

export class MongoStorageRepository extends StorageRepository {
  private readonly conn: Connection;
  private readonly models: MongoModels;

  /** Does not open a connection; `connect()` does (mirrors PrismaClient's lazy construction). */
  constructor(
    private readonly databaseUrl: string,
    private readonly poolSize: number = DEFAULT_POOL_SIZE,
  ) {
    super();
    this.conn = mongoose.createConnection();
    this.models = registerModels(this.conn);
  }

  /** The shared connection and models, for the control-plane adapter in this package only. */
  get connection(): { conn: Connection; models: MongoModels } {
    return { conn: this.conn, models: this.models };
  }

  async connect(): Promise<void> {
    await this.conn.openUri(this.databaseUrl, {
      serverSelectionTimeoutMS: 10_000,
      // Fail fast instead of queueing commands forever while disconnected;
      // callers (readiness, ingestion) must see the outage.
      bufferCommands: false,
      autoIndex: false,
      autoCreate: false,
      maxPoolSize: this.poolSize,
    });

    const db = this.conn.db;

    if (!db) {
      throw new ConfigurationError("MongoDB connection opened without a database handle");
    }

    const hello = (await db.admin().command({ hello: 1 })) as { setName?: string; msg?: string };

    if (!hello.setName && hello.msg !== "isdbgrid") {
      await this.conn.close();

      throw new ConfigurationError(
        "MongoDB must run as a replica set (or sharded cluster): PulseHook's transactional outbox requires multi-document transactions, which standalone mongod does not support. Start mongod with --replSet and initiate it.",
      );
    }

    for (const model of Object.values(this.models) as Model<unknown>[]) {
      await model.createCollection();
      await model.createIndexes();
    }
  }

  async disconnect(): Promise<void> {
    await this.conn.close();
  }

  async ping(): Promise<boolean> {
    try {
      if (this.conn.readyState !== mongoose.ConnectionStates.connected || !this.conn.db) return false;

      await this.conn.db.admin().command({ ping: 1 });

      return true;
    } catch {
      return false;
    }
  }

  // --- Tenants ---

  async createTenant(input: CreateTenantInput): Promise<Tenant> {
    try {
      const doc = await this.models.tenants.create({ name: input.name, ...(input.slug ? { slug: input.slug } : {}) });

      return mapTenant(doc.toObject() as TenantDoc);
    } catch (err) {
      if (isDuplicateKey(err)) throw new ConflictError("Organization slug already exists");

      throw err;
    }
  }

  async getTenant(id: string): Promise<Tenant | null> {
    const doc = await this.models.tenants.findById(id).lean<TenantDoc>().exec();

    return doc ? mapTenant(doc) : null;
  }

  async getTenants(ids: string[]): Promise<Tenant[]> {
    if (ids.length === 0) return [];

    const docs = await this.models.tenants
      .find({ _id: { $in: ids } })
      .lean<Array<TenantDoc>>()
      .exec();

    return docs.map(mapTenant);
  }

  async updateTenant(id: string, patch: TenantPatch): Promise<Tenant> {
    const $set: Partial<TenantDoc> = {};

    if (patch.name !== undefined) $set.name = patch.name;

    if (patch.status !== undefined) $set.status = patch.status;

    if (patch.statusReason !== undefined) $set.statusReason = patch.statusReason;

    if (patch.slug !== undefined) $set.slug = patch.slug;

    let doc: TenantDoc | null;

    try {
      doc = await this.models.tenants
        .findOneAndUpdate({ _id: id }, { $set }, { returnDocument: "after", runValidators: true })
        .lean<TenantDoc>()
        .exec();
    } catch (err) {
      if (isDuplicateKey(err)) throw new ConflictError("Organization slug already exists");

      throw err;
    }

    if (!doc) throw new NotFoundError(`Tenant ${id} not found`);

    return mapTenant(doc);
  }

  async listTenants(page: CursorPage): Promise<PaginatedResult<Tenant>> {
    return seekPage(this.models.tenants, {}, page, mapTenant);
  }

  // --- Webhook sources ---

  async createWebhookSource(input: CreateWebhookSourceInput): Promise<WebhookSource> {
    const doc = await this.models.webhookSources.create({
      tenantId: input.tenantId,
      projectId: input.projectId ?? null,
      environmentId: input.environmentId ?? null,
      provider: input.provider,
      name: input.name,
      allowedEventTypes: input.allowedEventTypes ?? [],
      secretCiphertext: input.secretCiphertext,
    });

    return mapWebhookSource(doc.toObject() as WebhookSourceDoc);
  }

  async getWebhookSource(id: string): Promise<WebhookSource | null> {
    const doc = await this.models.webhookSources.findById(id).lean<WebhookSourceDoc>().exec();

    return doc ? mapWebhookSource(doc) : null;
  }

  async getWebhookSourceSecret(id: string): Promise<WebhookSourceSecret | null> {
    const doc = await this.models.webhookSources
      .findById(id, { secretCiphertext: 1 })
      .lean<Pick<WebhookSourceDoc, "_id" | "secretCiphertext">>()
      .exec();

    if (!doc) return null;

    return { webhookSourceId: doc._id, secretCiphertext: mapEnvelope(doc.secretCiphertext) };
  }

  async updateWebhookSource(id: string, patch: UpdateWebhookSourceInput): Promise<WebhookSource> {
    const $set: Record<string, unknown> = {};

    if (patch.name !== undefined) $set.name = patch.name;

    if (patch.active !== undefined) $set.active = patch.active;

    const doc = await this.models.webhookSources
      .findOneAndUpdate({ _id: id }, { $set }, { returnDocument: "after", runValidators: true })
      .lean<WebhookSourceDoc>()
      .exec();

    if (!doc) throw new NotFoundError(`Webhook source ${id} not found`);

    return mapWebhookSource(doc);
  }

  async listWebhookSources(
    tenantId: string,
    page: CursorPage,
    filter?: ScopeFilter,
  ): Promise<PaginatedResult<WebhookSource>> {
    return seekPage(this.models.webhookSources, { tenantId, ...scopeFilter(filter) }, page, mapWebhookSource);
  }

  async countWebhookSources(tenantId: string, filter?: ResourceScopeFilter): Promise<number> {
    return this.models.webhookSources.countDocuments({ tenantId, ...scopeFilter(filter) }).exec();
  }

  // --- Delivery targets ---

  async createDeliveryTarget(input: CreateDeliveryTargetInput): Promise<DeliveryTarget> {
    const doc = await this.models.deliveryTargets.create({
      tenantId: input.tenantId,
      projectId: input.projectId ?? null,
      environmentId: input.environmentId ?? null,
      name: input.name,
      destinationUrl: input.destinationUrl,
      timeoutMs: input.timeoutMs ?? 15_000,
      rateLimitPerSec: input.rateLimitPerSec ?? null,
      retryPolicyOverride: input.retryPolicyOverride ?? null,
      headersCiphertext: input.headersCiphertext ?? null,
    });

    return mapDeliveryTarget(doc.toObject() as DeliveryTargetDoc);
  }

  async getDeliveryTarget(id: string): Promise<DeliveryTarget | null> {
    const doc = await this.models.deliveryTargets.findById(id).lean<DeliveryTargetDoc>().exec();

    return doc ? mapDeliveryTarget(doc) : null;
  }

  async updateDeliveryTarget(id: string, patch: UpdateDeliveryTargetInput): Promise<DeliveryTarget> {
    const $set: Record<string, unknown> = {};

    if (patch.name !== undefined) $set.name = patch.name;

    if (patch.destinationUrl !== undefined) $set.destinationUrl = patch.destinationUrl;

    if (patch.active !== undefined) $set.active = patch.active;

    if (patch.timeoutMs !== undefined) $set.timeoutMs = patch.timeoutMs;

    if (patch.rateLimitPerSec !== undefined) $set.rateLimitPerSec = patch.rateLimitPerSec;

    if (patch.retryPolicyOverride !== undefined) $set.retryPolicyOverride = patch.retryPolicyOverride;

    if (patch.headersCiphertext !== undefined) $set.headersCiphertext = patch.headersCiphertext;

    const doc = await this.models.deliveryTargets
      .findOneAndUpdate({ _id: id }, { $set }, { returnDocument: "after", runValidators: true })
      .lean<DeliveryTargetDoc>()
      .exec();

    if (!doc) throw new NotFoundError(`Delivery target ${id} not found`);

    return mapDeliveryTarget(doc);
  }

  async deleteDeliveryTarget(id: string): Promise<void> {
    const session = await this.conn.startSession();

    try {
      await session.withTransaction(async () => {
        const res = await this.models.deliveryTargets.deleteOne({ _id: id }, { session }).exec();

        if (res.deletedCount === 0) throw new NotFoundError(`Delivery target ${id} not found`);

        await this.models.outbox.deleteMany({ targetId: id }, { session }).exec();
        await this.models.deliveryAttempts.deleteMany({ targetId: id }, { session }).exec();
        await this.models.deadLetters.deleteMany({ targetId: id }, { session }).exec();
      });
    } finally {
      await session.endSession();
    }
  }

  async listDeliveryTargets(
    tenantId: string,
    page: CursorPage,
    filter?: ScopeFilter,
  ): Promise<PaginatedResult<DeliveryTarget>> {
    return seekPage(this.models.deliveryTargets, { tenantId, ...scopeFilter(filter) }, page, mapDeliveryTarget);
  }

  async countDeliveryTargets(tenantId: string, filter?: ResourceScopeFilter): Promise<number> {
    return this.models.deliveryTargets.countDocuments({ tenantId, ...scopeFilter(filter) }).exec();
  }

  async listActiveDeliveryTargets(tenantId: string): Promise<DeliveryTarget[]> {
    const docs = await this.models.deliveryTargets.find({ tenantId, active: true }).lean<DeliveryTargetDoc[]>().exec();

    return docs.map(mapDeliveryTarget);
  }

  async updateCircuitBreakerSnapshot(targetId: string, state: CircuitBreakerState): Promise<void> {
    const res = await this.models.deliveryTargets
      .updateOne({ _id: targetId }, { $set: { circuitBreakerState: state, circuitBreakerUpdatedAt: new Date() } })
      .exec();

    if (res.matchedCount === 0) throw new NotFoundError(`Delivery target ${targetId} not found`);
  }

  // --- Events + transactional outbox ---

  async createEventWithOutbox(
    input: CreateEventInput,
  ): Promise<{ event: EventRecord; outboxRecords: OutboxRecord[] } | null> {
    const environmentId = input.environmentId ?? null;
    const session = await this.conn.startSession();

    try {
      let result: { event: EventRecord; outboxRecords: OutboxRecord[] } | null = null;

      // withTransaction retries the callback on TransientTransactionError
      // (e.g. a write conflict with a concurrent duplicate), so the result is
      // reassigned on each attempt rather than accumulated.
      await session.withTransaction(async () => {
        const [eventDoc] = await this.models.events.create(
          [
            {
              tenantId: input.tenantId,
              projectId: input.projectId ?? null,
              environmentId,
              webhookSourceId: input.webhookSourceId,
              provider: input.provider,
              eventType: input.eventType,
              externalEventId: input.externalEventId,
              idempotencyKey: input.idempotencyKey,
              payloadCiphertext: input.payloadCiphertext,
              payloadMetadata: input.payloadMetadata,
              payloadHash: input.payloadHash,
              receivedAt: new Date(),
            },
          ],
          { session },
        );

        const event = mapEvent(eventDoc!.toObject() as EventDoc);

        // Fan out within the event's environment only ({environmentId: null}
        // also matches targets written before the field existed).
        const activeTargets = await this.models.deliveryTargets
          .find({ tenantId: input.tenantId, active: true, environmentId }, { _id: 1 })
          .session(session)
          .lean<Array<{ _id: string }>>()
          .exec();

        const outboxDocs =
          activeTargets.length > 0
            ? await this.models.outbox.insertMany(
                activeTargets.map((t) => ({
                  eventId: event.id,
                  targetId: t._id,
                  origin: DeliveryOrigin.Ingest,
                  status: OutboxStatus.Pending,
                })),
                { session },
              )
            : [];

        result = { event, outboxRecords: outboxDocs.map((d) => mapOutbox(d.toObject() as OutboxDoc)) };
      });

      return result;
    } catch (err) {
      if (isIdempotencyKeyViolation(err)) {
        return null;
      }

      throw err;
    } finally {
      await session.endSession();
    }
  }

  async getEvent(id: string): Promise<EventRecord | null> {
    const doc = await this.models.events.findById(id).lean<EventDoc>().exec();

    return doc ? mapEvent(doc) : null;
  }

  async getEvents(ids: string[]): Promise<EventRecord[]> {
    if (ids.length === 0) return [];

    const docs = await this.models.events
      .find({ _id: { $in: ids } })
      .lean<Array<EventDoc>>()
      .exec();

    return docs.map(mapEvent);
  }

  async getEventByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<EventRecord | null> {
    const doc = await this.models.events.findOne({ tenantId, idempotencyKey }).lean<EventDoc>().exec();

    return doc ? mapEvent(doc) : null;
  }

  async listEvents(
    tenantId: string,
    page: CursorPage,
    filter?: EventListFilter,
  ): Promise<PaginatedResult<EventRecord>> {
    return seekPage(
      this.models.events,
      { tenantId, ...scopeFilter(filter), ...(filter?.status ? { status: filter.status } : {}) },
      page,
      mapEvent,
    );
  }

  async purgeEvents(tenantId: string, before: Date, limit: number): Promise<number> {
    const rows = await this.models.events
      .find({ tenantId, createdAt: { $lt: before }, status: { $in: ["delivered", "failed", "dead_lettered"] } })
      .sort({ createdAt: 1 })
      .limit(limit)
      .select({ _id: 1 })
      .lean<Array<{ _id: string }>>()
      .exec();

    if (rows.length === 0) return 0;

    const ids = rows.map((r) => r._id);

    // No cascades here: children first, so a failure part-way leaves events (retried next run), never orphans.
    await Promise.all([
      this.models.deliveryAttempts.deleteMany({ eventId: { $in: ids } }).exec(),
      this.models.deadLetters.deleteMany({ eventId: { $in: ids } }).exec(),
      this.models.outbox.deleteMany({ eventId: { $in: ids } }).exec(),
      this.models.replays.deleteMany({ originalEventId: { $in: ids } }).exec(),
    ]);

    return (await this.models.events.deleteMany({ _id: { $in: ids } }).exec()).deletedCount ?? 0;
  }

  async countEventsByStatus(tenantId: string, since: Date): Promise<Record<string, number>> {
    const groups = await this.models.events
      .aggregate<{ _id: string; n: number }>([
        { $match: { tenantId, createdAt: { $gte: since } } },
        { $group: { _id: "$status", n: { $sum: 1 } } },
      ])
      .exec();

    return Object.fromEntries(groups.map((g) => [g._id, g.n]));
  }

  async updateEventStatus(id: string, status: EventRecord["status"]): Promise<void> {
    const res = await this.models.events.updateOne({ _id: id }, { $set: { status } }, { runValidators: true }).exec();

    if (res.matchedCount === 0) throw new NotFoundError(`Event ${id} not found`);
  }

  // --- Outbox publisher ---

  // Concurrent worker replicas poll the same 'pending' rows (ADR-009); a bare
  // find() here would let two replicas hand the same row to two enqueue
  // attempts. Mongo has no FOR UPDATE SKIP LOCKED, but findOneAndUpdate is
  // atomic per document, so claiming one at a time still prevents that race.
  // A stale claim — the claimant crashed before releasing or publishing —
  // expires after OUTBOX_CLAIM_TIMEOUT_MS so the row isn't stranded.
  async fetchPendingOutboxBatch(limit: number): Promise<OutboxRecord[]> {
    const cutoff = new Date(Date.now() - OUTBOX_CLAIM_TIMEOUT_MS);
    const claimed: OutboxDoc[] = [];

    for (let i = 0; i < limit; i++) {
      // eslint-disable-next-line no-await-in-loop
      const doc = await this.models.outbox
        .findOneAndUpdate(
          { status: "pending", $or: [{ claimedAt: null }, { claimedAt: { $lt: cutoff } }] },
          { $set: { claimedAt: new Date() } },
          { sort: { createdAt: 1, _id: 1 }, returnDocument: "after" },
        )
        .lean<OutboxDoc>()
        .exec();

      if (!doc) break;

      claimed.push(doc);
    }

    return claimed.map(mapOutbox);
  }

  async releaseOutboxClaim(id: string): Promise<void> {
    // Best-effort: the row may already have moved past 'pending' by the time
    // an enqueue failure unwinds, which is fine — this only ever needs to
    // clear a claim that's still blocking a retry.
    await this.models.outbox.updateOne({ _id: id, status: "pending" }, { $set: { claimedAt: null } }).exec();
  }

  async markOutboxPublished(id: string): Promise<void> {
    const res = await this.models.outbox
      .updateOne({ _id: id }, { $set: { status: "published", publishedAt: new Date() } })
      .exec();

    if (res.matchedCount === 0) throw new NotFoundError(`Outbox record ${id} not found`);
  }

  async markPublishedAndQueued(eventId: string, outboxIds: string[], queueEvent: boolean): Promise<void> {
    const session = await this.conn.startSession();

    try {
      await session.withTransaction(async () => {
        await this.models.outbox
          .updateMany(
            { _id: { $in: outboxIds }, eventId },
            { $set: { status: "published", publishedAt: new Date() } },
            { session },
          )
          .exec();

        if (queueEvent) {
          await this.models.events
            .updateOne({ _id: eventId, status: "received" }, { $set: { status: "queued" } }, { session })
            .exec();
        }
      });
    } finally {
      await session.endSession();
    }
  }

  async markOutboxFailed(id: string, error: string): Promise<void> {
    const res = await this.models.outbox
      .updateOne({ _id: id }, { $set: { status: "failed", lastError: error }, $inc: { attempts: 1 } })
      .exec();

    if (res.matchedCount === 0) throw new NotFoundError(`Outbox record ${id} not found`);
  }

  async createReplayOutboxRecord(
    eventId: string,
    targetId: string,
    origin: Exclude<DeliveryOrigin, "ingest">,
  ): Promise<OutboxRecord> {
    const doc = await this.models.outbox.create({ eventId, targetId, origin, status: OutboxStatus.Pending });

    return mapOutbox(doc.toObject() as OutboxDoc);
  }

  // --- Delivery attempts ---

  async createDeliveryAttempt(input: CreateDeliveryAttemptInput): Promise<DeliveryAttemptRecord> {
    const data = {
      tenantId: input.tenantId,
      eventId: input.eventId,
      targetId: input.targetId,
      attemptNumber: input.attemptNumber,
      httpStatus: input.httpStatus,
      outcome: input.outcome,
      latencyMs: input.latencyMs,
      errorCategory: input.errorCategory,
      errorCode: input.errorCode ?? null,
      responseHeaders: input.responseHeaders ?? null,
      responseBody: input.responseBody ?? null,
      isReplay: input.isReplay,
      outboxRecordId: input.outboxRecordId,
      requestBytes: input.requestBytes,
    };

    const doc = await this.models.deliveryAttempts.create(data);

    return mapDeliveryAttempt(doc.toObject() as DeliveryAttemptDoc);
  }

  async listDeliveryAttempts(eventId: string, page: CursorPage): Promise<PaginatedResult<DeliveryAttemptRecord>> {
    return seekPage(this.models.deliveryAttempts, { eventId }, page, mapDeliveryAttempt);
  }

  async listTenantDeliveryAttempts(
    tenantId: string,
    page: CursorPage,
    filter: DeliveryLogFilter = {},
  ): Promise<PaginatedResult<DeliveryAttemptRecord>> {
    const where: Record<string, unknown> = { tenantId };

    if (filter.outcome) where.outcome = filter.outcome;
    else if (filter.result === "failures") where.outcome = { $ne: "success" };

    if (filter.targetId) where.targetId = filter.targetId;

    if (filter.targetIds) where.targetId = { $in: filter.targetIds };

    return seekPage(this.models.deliveryAttempts, where, page, mapDeliveryAttempt);
  }

  async countDeliveryAttempts(eventId: string, targetId: string): Promise<number> {
    return this.models.deliveryAttempts.countDocuments({ eventId, targetId }).exec();
  }

  // --- Facts ---

  async listEventFacts(query: FactsQuery): Promise<EventFact[]> {
    const docs = await this.models.events
      .find(factsMatch(query), {
        _id: 1,
        tenantId: 1,
        projectId: 1,
        environmentId: 1,
        webhookSourceId: 1,
        "payloadMetadata.sizeBytes": 1,
        createdAt: 1,
      })
      .sort({ createdAt: 1, _id: 1 })
      .limit(query.limit)
      .lean<
        Pick<
          EventDoc,
          "_id" | "tenantId" | "projectId" | "environmentId" | "webhookSourceId" | "payloadMetadata" | "createdAt"
        >[]
      >()
      .exec();

    return docs.map((d) => ({
      id: d._id,
      organizationId: d.tenantId,
      projectId: d.projectId ?? null,
      environmentId: d.environmentId ?? null,
      sourceId: d.webhookSourceId,
      payloadBytes: d.payloadMetadata.sizeBytes,
      createdAt: d.createdAt,
    }));
  }

  async listAttemptFacts(query: FactsQuery): Promise<AttemptFact[]> {
    const docs = await this.models.deliveryAttempts
      .find({ ...factsMatch(query), tenantId: { $ne: null } })
      .sort({ createdAt: 1, _id: 1 })
      .limit(query.limit)
      .lean<DeliveryAttemptDoc[]>()
      .exec();

    const events = new Map(
      (
        await this.models.events
          .find(
            { _id: { $in: [...new Set(docs.map((d) => d.eventId))] } },
            { _id: 1, projectId: 1, environmentId: 1, webhookSourceId: 1 },
          )
          .lean<Pick<EventDoc, "_id" | "projectId" | "environmentId" | "webhookSourceId">[]>()
          .exec()
      ).map((e) => [e._id, e]),
    );

    return docs.flatMap((d) => {
      const event = events.get(d.eventId);

      // An attempt whose event was purged in between has no scope left to report.
      if (!event) return [];

      return [
        {
          id: d._id,
          organizationId: d.tenantId!,
          eventId: d.eventId,
          targetId: d.targetId,
          projectId: event.projectId ?? null,
          environmentId: event.environmentId ?? null,
          sourceId: event.webhookSourceId,
          outboxRecordId: d.outboxRecordId ?? null,
          attemptNumber: d.attemptNumber,
          outcome: d.outcome,
          httpStatus: d.httpStatus ?? null,
          requestBytes: d.requestBytes ?? null,
          createdAt: d.createdAt,
        },
      ];
    });
  }

  // --- Dead-letter queue ---

  async createDeadLetterEvent(input: CreateDeadLetterEventInput): Promise<DeadLetterEventRecord> {
    const doc = await this.models.deadLetters.create({
      tenantId: input.tenantId,
      eventId: input.eventId,
      targetId: input.targetId,
      reason: input.reason,
      attemptCount: input.attemptCount,
      lastErrorCategory: input.lastErrorCategory,
      lastAttemptId: input.lastAttemptId,
    });

    return mapDeadLetter(doc.toObject() as DeadLetterDoc);
  }

  async getDeadLetterEvent(id: string): Promise<DeadLetterEventRecord | null> {
    const doc = await this.models.deadLetters.findById(id).lean<DeadLetterDoc>().exec();

    return doc ? mapDeadLetter(doc) : null;
  }

  async countDeadLetterEvents(tenantId: string, since: Date): Promise<number> {
    return this.models.deadLetters.countDocuments({ tenantId, createdAt: { $gte: since } }).exec();
  }

  async listDeadLetterEvents(tenantId: string, page: CursorPage): Promise<PaginatedResult<DeadLetterEventRecord>> {
    return seekPage(this.models.deadLetters, { tenantId }, page, mapDeadLetter);
  }

  // --- Replay audit trail ---

  async recordReplay(record: Omit<ReplayRecord, "id" | "createdAt">): Promise<ReplayRecord> {
    const doc = await this.models.replays.create({
      originalEventId: record.originalEventId,
      targetId: record.targetId,
      initiatedBy: record.initiatedBy,
      createdOutboxRecordId: record.createdOutboxRecordId,
    });

    return mapReplay(doc.toObject() as ReplayDoc);
  }
}
