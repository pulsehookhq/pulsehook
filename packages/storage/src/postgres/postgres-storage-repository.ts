import {
  StorageRepository,
  type Tenant,
  type TenantStatus,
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
  type EventPayloadMetadata,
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
  ConflictError,
  InvalidCursorError,
  NotFoundError,
  normalizePageLimit,
  MS_PER_MINUTE,
  EventProcessingStatus,
  OutboxStatus,
  DeliveryOutcome,
} from "@pulsehook/core";
import { PrismaClient, Prisma } from "../../generated/postgres-client";
import type {
  Tenant as PgTenant,
  WebhookSource as PgWebhookSource,
  DeliveryTarget as PgDeliveryTarget,
  Event as PgEvent,
  OutboxRecord as PgOutboxRecord,
  DeliveryAttempt as PgDeliveryAttempt,
  DeadLetterEvent as PgDeadLetterEvent,
  ReplayRecord as PgReplayRecord,
} from "../../generated/postgres-client";
import { encodeCursor, decodeCursor } from "../cursor";

// How long an outbox claim (see fetchPendingOutboxBatch) survives without
// being published or explicitly released before another poller may retry
// the row — bounds how long a crashed claimant can strand it.
const OUTBOX_CLAIM_TIMEOUT_MS = MS_PER_MINUTE;

function isUniqueConstraintViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/** Prisma raises P2025 when an update/delete matches no row; surface it as the domain NotFoundError, same as the Mongo adapter. */
async function orNotFound<T>(op: Promise<T>, what: string): Promise<T> {
  try {
    return await op;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
      throw new NotFoundError(`${what} not found`);
    }

    throw err;
  }
}

/** Unique violations become the domain ConflictError, so both adapters report duplicates identically. */
async function orConflict<T>(op: Promise<T>, what: string): Promise<T> {
  try {
    return await op;
  } catch (err) {
    if (isUniqueConstraintViolation(err)) throw new ConflictError(`${what} already exists`);

    throw err;
  }
}

/** A scope filter as a Prisma `where` fragment; `undefined` fields don't filter, `null` selects unscoped rows. */
function scopeWhere(filter: ResourceScopeFilter | undefined): {
  projectId?: string | null;
  environmentId?: string | null;
  active?: boolean;
} {
  const where: { projectId?: string | null; environmentId?: string | null; active?: boolean } = {};

  if (filter?.projectId !== undefined) where.projectId = filter.projectId;

  if (filter?.environmentId !== undefined) where.environmentId = filter.environmentId;

  if (filter?.active !== undefined) where.active = filter.active;

  return where;
}

function mapTenant(row: PgTenant): Tenant {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    status: row.status as TenantStatus,
    statusReason: row.statusReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapWebhookSource(row: PgWebhookSource): WebhookSource {
  return {
    id: row.id,
    tenantId: row.tenantId,
    projectId: row.projectId,
    environmentId: row.environmentId,
    provider: row.provider,
    name: row.name,
    active: row.active,
    allowedEventTypes: row.allowedEventTypes.length > 0 ? row.allowedEventTypes : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapDeliveryTarget(row: PgDeliveryTarget): DeliveryTarget {
  return {
    id: row.id,
    tenantId: row.tenantId,
    projectId: row.projectId,
    environmentId: row.environmentId,
    name: row.name,
    destinationUrl: row.destinationUrl,
    active: row.active,
    timeoutMs: row.timeoutMs,
    rateLimitPerSec: row.rateLimitPerSec,
    retryPolicyOverride: (row.retryPolicyOverride as RetryPolicyOverride | null) ?? null,
    headersCiphertext: (row.headersCiphertext as unknown as EncryptionEnvelope | null) ?? null,
    circuitBreakerSnapshot:
      row.circuitBreakerState && row.circuitBreakerUpdated
        ? { state: row.circuitBreakerState as CircuitBreakerState, updatedAt: row.circuitBreakerUpdated }
        : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapEvent(row: PgEvent): EventRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    projectId: row.projectId,
    environmentId: row.environmentId,
    webhookSourceId: row.webhookSourceId,
    provider: row.provider,
    eventType: row.eventType,
    externalEventId: row.externalEventId,
    idempotencyKey: row.idempotencyKey,
    payloadCiphertext: row.payloadCiphertext as unknown as EncryptionEnvelope,
    payloadMetadata: row.payloadMetadata as unknown as EventPayloadMetadata,
    payloadHash: row.payloadHash,
    status: row.status,
    receivedAt: row.receivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Prisma enum values can't contain "-", so the stored value is dlq_replay. */
function toDbOrigin(origin: DeliveryOrigin): "ingest" | "replay" | "dlq_replay" {
  return origin === DeliveryOrigin.DlqReplay ? "dlq_replay" : origin;
}

function mapOutbox(row: PgOutboxRecord): OutboxRecord {
  return {
    id: row.id,
    eventId: row.eventId,
    targetId: row.targetId,
    origin: row.origin === "dlq_replay" ? DeliveryOrigin.DlqReplay : row.origin,
    status: row.status,
    attempts: row.attempts,
    lastError: row.lastError,
    createdAt: row.createdAt,
    publishedAt: row.publishedAt,
  };
}

function mapDeliveryAttempt(row: PgDeliveryAttempt): DeliveryAttemptRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    eventId: row.eventId,
    targetId: row.targetId,
    attemptNumber: row.attemptNumber,
    httpStatus: row.httpStatus,
    outcome: row.outcome,
    latencyMs: row.latencyMs,
    errorCategory: row.errorCategory,
    errorCode: row.errorCode,
    responseHeaders: (row.responseHeaders as Record<string, string> | null) ?? null,
    responseBody: row.responseBody,
    isReplay: row.isReplay,
    outboxRecordId: row.outboxRecordId,
    requestBytes: row.requestBytes,
    createdAt: row.createdAt,
  };
}

/** Rows created at or before `until`, after the `(createdAt, id)` cursor. */
function factsWhere(query: FactsQuery) {
  const after = query.after;

  return {
    createdAt: { lte: query.until },
    ...(after
      ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] }
      : {}),
  };
}

const FACTS_ORDER = [{ createdAt: "asc" as const }, { id: "asc" as const }];

function mapDeadLetter(row: PgDeadLetterEvent): DeadLetterEventRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    eventId: row.eventId,
    targetId: row.targetId,
    reason: row.reason,
    attemptCount: row.attemptCount,
    lastErrorCategory: row.lastErrorCategory,
    lastAttemptId: row.lastAttemptId,
    createdAt: row.createdAt,
  };
}

function mapReplay(row: PgReplayRecord): ReplayRecord {
  return {
    id: row.id,
    originalEventId: row.originalEventId,
    targetId: row.targetId,
    initiatedBy: row.initiatedBy,
    createdOutboxRecordId: row.createdOutboxRecordId,
    createdAt: row.createdAt,
  };
}

/** Sets Prisma's `connection_limit` query param, preserving whatever else is already on the URL. */
function withPoolSize(databaseUrl: string, poolSize: number): string {
  const url = new URL(databaseUrl);

  url.searchParams.set("connection_limit", String(poolSize));

  return url.toString();
}

/**
 * PostgreSQL adapter for the domain-facing StorageRepository port (spec §4.2,
 * docs/architecture.md ADR-007/ADR-008). This is the ONLY place in the
 * codebase that imports the generated Prisma client — business services
 * never see Prisma types.
 */
/** Left to Prisma's own default (num_cpus * 2 + 1) when unset; explicit sizing matters on a horizontally-scaled fleet. */
const DEFAULT_POOL_SIZE = 10;

export class PostgresStorageRepository extends StorageRepository {
  private readonly prisma: PrismaClient;

  constructor(databaseUrl: string, poolSize: number = DEFAULT_POOL_SIZE) {
    super();
    this.prisma = new PrismaClient({ datasources: { db: { url: withPoolSize(databaseUrl, poolSize) } } });
  }

  /** The shared client, for the control-plane adapter in this package only (one connection pool per process). */
  get client(): PrismaClient {
    return this.prisma;
  }

  async connect(): Promise<void> {
    await this.prisma.$connect();
  }

  async disconnect(): Promise<void> {
    await this.prisma.$disconnect();
  }

  async ping(): Promise<boolean> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;

      return true;
    } catch {
      return false;
    }
  }

  // --- Tenants ---

  async createTenant(input: CreateTenantInput): Promise<Tenant> {
    const row = await orConflict(
      this.prisma.tenant.create({ data: { name: input.name, slug: input.slug ?? null } }),
      "Organization slug",
    );

    return mapTenant(row);
  }

  async getTenant(id: string): Promise<Tenant | null> {
    const row = await this.prisma.tenant.findUnique({ where: { id } });

    return row ? mapTenant(row) : null;
  }

  async getTenants(ids: string[]): Promise<Tenant[]> {
    if (ids.length === 0) return [];

    const rows = await this.prisma.tenant.findMany({ where: { id: { in: ids } } });

    return rows.map(mapTenant);
  }

  async updateTenant(id: string, patch: TenantPatch): Promise<Tenant> {
    const row = await orConflict(
      orNotFound(
        this.prisma.tenant.update({
          where: { id },
          data: {
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.status !== undefined ? { status: patch.status } : {}),
            ...(patch.statusReason !== undefined ? { statusReason: patch.statusReason } : {}),
            ...(patch.slug !== undefined ? { slug: patch.slug } : {}),
          },
        }),
        `Tenant ${id}`,
      ),
      "Organization slug",
    );

    return mapTenant(row);
  }

  async listTenants(page: CursorPage): Promise<PaginatedResult<Tenant>> {
    const limit = normalizePageLimit(page.limit);

    const rows = await this.prisma.tenant.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(page.cursor ? { cursor: { id: decodeCursor(page.cursor) }, skip: 1 } : {}),
    });

    await assertCursorNotStale(
      page.cursor,
      rows.length,
      async (id) => (await this.prisma.tenant.findUnique({ where: { id }, select: { id: true } })) !== null,
    );

    return toPage(rows, limit, mapTenant);
  }

  // --- Webhook sources ---

  async createWebhookSource(input: CreateWebhookSourceInput): Promise<WebhookSource> {
    const row = await this.prisma.webhookSource.create({
      data: {
        tenantId: input.tenantId,
        projectId: input.projectId ?? null,
        environmentId: input.environmentId ?? null,
        provider: input.provider,
        name: input.name,
        allowedEventTypes: input.allowedEventTypes ?? [],
        secretCiphertext: input.secretCiphertext as unknown as Prisma.InputJsonValue,
      },
    });

    return mapWebhookSource(row);
  }

  async getWebhookSource(id: string): Promise<WebhookSource | null> {
    const row = await this.prisma.webhookSource.findUnique({ where: { id } });

    return row ? mapWebhookSource(row) : null;
  }

  async getWebhookSourceSecret(id: string): Promise<WebhookSourceSecret | null> {
    const row = await this.prisma.webhookSource.findUnique({
      where: { id },
      select: { id: true, secretCiphertext: true },
    });

    if (!row) return null;

    return { webhookSourceId: row.id, secretCiphertext: row.secretCiphertext as unknown as EncryptionEnvelope };
  }

  async updateWebhookSource(id: string, patch: UpdateWebhookSourceInput): Promise<WebhookSource> {
    const row = await orNotFound(
      this.prisma.webhookSource.update({
        where: { id },
        data: {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.active !== undefined ? { active: patch.active } : {}),
        },
      }),
      `Webhook source ${id}`,
    );

    return mapWebhookSource(row);
  }

  async listWebhookSources(
    tenantId: string,
    page: CursorPage,
    filter?: ScopeFilter,
  ): Promise<PaginatedResult<WebhookSource>> {
    const limit = normalizePageLimit(page.limit);

    const rows = await this.prisma.webhookSource.findMany({
      where: { tenantId, ...scopeWhere(filter) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(page.cursor ? { cursor: { id: decodeCursor(page.cursor) }, skip: 1 } : {}),
    });

    await assertCursorNotStale(
      page.cursor,
      rows.length,
      async (id) => (await this.prisma.webhookSource.findUnique({ where: { id }, select: { id: true } })) !== null,
    );

    return toPage(rows, limit, mapWebhookSource);
  }

  async countWebhookSources(tenantId: string, filter?: ResourceScopeFilter): Promise<number> {
    return this.prisma.webhookSource.count({ where: { tenantId, ...scopeWhere(filter) } });
  }

  // --- Delivery targets ---

  async createDeliveryTarget(input: CreateDeliveryTargetInput): Promise<DeliveryTarget> {
    const row = await this.prisma.deliveryTarget.create({
      data: {
        tenantId: input.tenantId,
        projectId: input.projectId ?? null,
        environmentId: input.environmentId ?? null,
        name: input.name,
        destinationUrl: input.destinationUrl,
        timeoutMs: input.timeoutMs ?? 15000,
        rateLimitPerSec: input.rateLimitPerSec ?? null,
        retryPolicyOverride: (input.retryPolicyOverride ?? undefined) as Prisma.InputJsonValue | undefined,
        headersCiphertext: (input.headersCiphertext ?? undefined) as unknown as Prisma.InputJsonValue | undefined,
      },
    });

    return mapDeliveryTarget(row);
  }

  async getDeliveryTarget(id: string): Promise<DeliveryTarget | null> {
    const row = await this.prisma.deliveryTarget.findUnique({ where: { id } });

    return row ? mapDeliveryTarget(row) : null;
  }

  async updateDeliveryTarget(id: string, patch: UpdateDeliveryTargetInput): Promise<DeliveryTarget> {
    const row = await orNotFound(
      this.prisma.deliveryTarget.update({
        where: { id },
        data: {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.destinationUrl !== undefined ? { destinationUrl: patch.destinationUrl } : {}),
          ...(patch.active !== undefined ? { active: patch.active } : {}),
          ...(patch.timeoutMs !== undefined ? { timeoutMs: patch.timeoutMs } : {}),
          ...(patch.rateLimitPerSec !== undefined ? { rateLimitPerSec: patch.rateLimitPerSec } : {}),
          ...(patch.retryPolicyOverride !== undefined
            ? { retryPolicyOverride: patch.retryPolicyOverride as unknown as Prisma.InputJsonValue }
            : {}),
          ...(patch.headersCiphertext !== undefined
            ? { headersCiphertext: patch.headersCiphertext as unknown as Prisma.InputJsonValue }
            : {}),
        },
      }),
      `Delivery target ${id}`,
    );

    return mapDeliveryTarget(row);
  }

  async deleteDeliveryTarget(id: string): Promise<void> {
    await orNotFound(this.prisma.deliveryTarget.delete({ where: { id } }), `Delivery target ${id}`);
  }

  async listDeliveryTargets(
    tenantId: string,
    page: CursorPage,
    filter?: ScopeFilter,
  ): Promise<PaginatedResult<DeliveryTarget>> {
    const limit = normalizePageLimit(page.limit);

    const rows = await this.prisma.deliveryTarget.findMany({
      where: { tenantId, ...scopeWhere(filter) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(page.cursor ? { cursor: { id: decodeCursor(page.cursor) }, skip: 1 } : {}),
    });

    await assertCursorNotStale(
      page.cursor,
      rows.length,
      async (id) => (await this.prisma.deliveryTarget.findUnique({ where: { id }, select: { id: true } })) !== null,
    );

    return toPage(rows, limit, mapDeliveryTarget);
  }

  async countDeliveryTargets(tenantId: string, filter?: ResourceScopeFilter): Promise<number> {
    return this.prisma.deliveryTarget.count({ where: { tenantId, ...scopeWhere(filter) } });
  }

  async listActiveDeliveryTargets(tenantId: string): Promise<DeliveryTarget[]> {
    const rows = await this.prisma.deliveryTarget.findMany({ where: { tenantId, active: true } });

    return rows.map(mapDeliveryTarget);
  }

  async updateCircuitBreakerSnapshot(targetId: string, state: CircuitBreakerState): Promise<void> {
    await orNotFound(
      this.prisma.deliveryTarget.update({
        where: { id: targetId },
        data: { circuitBreakerState: state, circuitBreakerUpdated: new Date() },
      }),
      `Delivery target ${targetId}`,
    );
  }

  // --- Events + transactional outbox ---

  async purgeEvents(tenantId: string, before: Date, limit: number): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.event.findMany({
        where: {
          tenantId,
          createdAt: { lt: before },
          status: {
            in: [EventProcessingStatus.Delivered, EventProcessingStatus.Failed, EventProcessingStatus.DeadLettered],
          },
        },
        select: { id: true },
        orderBy: { createdAt: "asc" },
        take: limit,
      });

      if (rows.length === 0) return 0;

      const ids = rows.map((r) => r.id);

      // Outbox rows, attempts and dead letters go with the event (ON DELETE CASCADE); replay records have no FK.
      await tx.replayRecord.deleteMany({ where: { originalEventId: { in: ids } } });

      return (await tx.event.deleteMany({ where: { id: { in: ids } } })).count;
    });
  }

  async createEventWithOutbox(
    input: CreateEventInput,
  ): Promise<{ event: EventRecord; outboxRecords: OutboxRecord[] } | null> {
    const environmentId = input.environmentId ?? null;

    try {
      return await this.prisma.$transaction(async (tx) => {
        const eventRow = await tx.event.create({
          data: {
            tenantId: input.tenantId,
            projectId: input.projectId ?? null,
            environmentId,
            webhookSourceId: input.webhookSourceId,
            provider: input.provider,
            eventType: input.eventType,
            externalEventId: input.externalEventId,
            idempotencyKey: input.idempotencyKey,
            payloadCiphertext: input.payloadCiphertext as unknown as Prisma.InputJsonValue,
            payloadMetadata: input.payloadMetadata as unknown as Prisma.InputJsonValue,
            payloadHash: input.payloadHash,
            receivedAt: new Date(),
          },
        });

        // Fan out within the event's environment only: staging traffic never
        // reaches production targets (null matches null for unscoped rows).
        const activeTargets = await tx.deliveryTarget.findMany({
          where: { tenantId: input.tenantId, active: true, environmentId },
          select: { id: true },
        });

        // A single createMany + findMany round trip instead of N individual
        // creates: Prisma's transaction connection can't pipeline separate
        // create() calls, so N targets meant N serialized round trips here.
        const outboxRows =
          activeTargets.length > 0
            ? await (async () => {
                await tx.outboxRecord.createMany({
                  data: activeTargets.map((t) => ({
                    eventId: eventRow.id,
                    targetId: t.id,
                    origin: DeliveryOrigin.Ingest,
                    status: OutboxStatus.Pending,
                  })),
                });

                return tx.outboxRecord.findMany({ where: { eventId: eventRow.id } });
              })()
            : [];

        return { event: mapEvent(eventRow), outboxRecords: outboxRows.map(mapOutbox) };
      });
    } catch (err) {
      if (isUniqueConstraintViolation(err)) {
        return null;
      }

      throw err;
    }
  }

  async getEvent(id: string): Promise<EventRecord | null> {
    const row = await this.prisma.event.findUnique({ where: { id } });

    return row ? mapEvent(row) : null;
  }

  async getEvents(ids: string[]): Promise<EventRecord[]> {
    if (ids.length === 0) return [];

    const rows = await this.prisma.event.findMany({ where: { id: { in: ids } } });

    return rows.map(mapEvent);
  }

  async getEventByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<EventRecord | null> {
    const row = await this.prisma.event.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });

    return row ? mapEvent(row) : null;
  }

  async listEvents(
    tenantId: string,
    page: CursorPage,
    filter?: EventListFilter,
  ): Promise<PaginatedResult<EventRecord>> {
    const limit = normalizePageLimit(page.limit);

    const rows = await this.prisma.event.findMany({
      where: { tenantId, ...scopeWhere(filter), ...(filter?.status ? { status: filter.status } : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(page.cursor ? { cursor: { id: decodeCursor(page.cursor) }, skip: 1 } : {}),
    });

    await assertCursorNotStale(
      page.cursor,
      rows.length,
      async (id) => (await this.prisma.event.findUnique({ where: { id }, select: { id: true } })) !== null,
    );

    return toPage(rows, limit, mapEvent);
  }

  async countEventsByStatus(tenantId: string, since: Date): Promise<Record<string, number>> {
    const groups = await this.prisma.event.groupBy({
      by: ["status"],
      where: { tenantId, createdAt: { gte: since } },
      _count: { _all: true },
    });

    return Object.fromEntries(groups.map((g) => [g.status, g._count._all]));
  }

  async updateEventStatus(id: string, status: EventRecord["status"]): Promise<void> {
    await orNotFound(this.prisma.event.update({ where: { id }, data: { status } }), `Event ${id}`);
  }

  // --- Outbox publisher ---

  // Concurrent worker replicas poll the same 'pending' rows (ADR-009); a bare
  // SELECT here would let two replicas hand the same row to two enqueue
  // attempts. The claim below is atomic (FOR UPDATE SKIP LOCKED, so racing
  // claimants never block on each other, just split the batch) and a stale
  // claim — the claimant crashed before releasing or publishing — expires
  // after OUTBOX_CLAIM_TIMEOUT_MS so the row isn't stranded.
  async fetchPendingOutboxBatch(limit: number): Promise<OutboxRecord[]> {
    const claimed = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE "outbox_records"
      SET "claimed_at" = now()
      WHERE "id" IN (
        SELECT "id" FROM "outbox_records"
        WHERE "status" = 'pending'::"OutboxStatusDb"
          AND ("claimed_at" IS NULL OR "claimed_at" < now() - (${OUTBOX_CLAIM_TIMEOUT_MS} * interval '1 millisecond'))
        ORDER BY "created_at" ASC, "id" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id"
    `;

    if (claimed.length === 0) return [];

    const rows = await this.prisma.outboxRecord.findMany({ where: { id: { in: claimed.map((c) => c.id) } } });
    const byId = new Map(rows.map((r) => [r.id, r]));

    return claimed.map((c) => mapOutbox(byId.get(c.id)!)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async releaseOutboxClaim(id: string): Promise<void> {
    // Best-effort: the row may already have moved past 'pending' (published
    // or failed) by the time an enqueue failure unwinds, which is fine —
    // this only ever needs to clear a claim that's still blocking a retry.
    await this.prisma.outboxRecord.updateMany({
      where: { id, status: OutboxStatus.Pending },
      data: { claimedAt: null },
    });
  }

  async markOutboxPublished(id: string): Promise<void> {
    await orNotFound(
      this.prisma.outboxRecord.update({
        where: { id },
        data: { status: OutboxStatus.Published, publishedAt: new Date() },
      }),
      `Outbox record ${id}`,
    );
  }

  async markPublishedAndQueued(eventId: string, outboxIds: string[], queueEvent: boolean): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.outboxRecord.updateMany({
        where: { id: { in: outboxIds }, eventId },
        data: { status: OutboxStatus.Published, publishedAt: new Date() },
      }),
      ...(queueEvent
        ? [
            this.prisma.event.updateMany({
              where: { id: eventId, status: EventProcessingStatus.Received },
              data: { status: EventProcessingStatus.Queued },
            }),
          ]
        : []),
    ]);
  }

  async markOutboxFailed(id: string, error: string): Promise<void> {
    await orNotFound(
      this.prisma.outboxRecord.update({
        where: { id },
        data: { status: "failed", lastError: error, attempts: { increment: 1 } },
      }),
      `Outbox record ${id}`,
    );
  }

  async createReplayOutboxRecord(
    eventId: string,
    targetId: string,
    origin: Exclude<DeliveryOrigin, "ingest">,
  ): Promise<OutboxRecord> {
    const row = await this.prisma.outboxRecord.create({
      data: { eventId, targetId, origin: toDbOrigin(origin), status: OutboxStatus.Pending },
    });

    return mapOutbox(row);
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
      responseHeaders: input.responseHeaders ?? Prisma.DbNull,
      responseBody: input.responseBody ?? null,
      isReplay: input.isReplay,
      outboxRecordId: input.outboxRecordId,
      requestBytes: input.requestBytes,
    };

    return mapDeliveryAttempt(await this.prisma.deliveryAttempt.create({ data }));
  }

  async listDeliveryAttempts(eventId: string, page: CursorPage): Promise<PaginatedResult<DeliveryAttemptRecord>> {
    const limit = normalizePageLimit(page.limit);

    const rows = await this.prisma.deliveryAttempt.findMany({
      where: { eventId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(page.cursor ? { cursor: { id: decodeCursor(page.cursor) }, skip: 1 } : {}),
    });

    await assertCursorNotStale(
      page.cursor,
      rows.length,
      async (id) => (await this.prisma.deliveryAttempt.findUnique({ where: { id }, select: { id: true } })) !== null,
    );

    return toPage(rows, limit, mapDeliveryAttempt);
  }

  async listTenantDeliveryAttempts(
    tenantId: string,
    page: CursorPage,
    filter: DeliveryLogFilter = {},
  ): Promise<PaginatedResult<DeliveryAttemptRecord>> {
    const limit = normalizePageLimit(page.limit);

    const rows = await this.prisma.deliveryAttempt.findMany({
      where: {
        tenantId,
        ...(filter.outcome
          ? { outcome: filter.outcome }
          : filter.result === "failures"
            ? { outcome: { not: DeliveryOutcome.Success } }
            : {}),
        ...(filter.targetId ? { targetId: filter.targetId } : {}),
        ...(filter.targetIds ? { targetId: { in: filter.targetIds } } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(page.cursor ? { cursor: { id: decodeCursor(page.cursor) }, skip: 1 } : {}),
    });

    await assertCursorNotStale(
      page.cursor,
      rows.length,
      async (id) => (await this.prisma.deliveryAttempt.findUnique({ where: { id }, select: { id: true } })) !== null,
    );

    return toPage(rows, limit, mapDeliveryAttempt);
  }

  async countDeliveryAttempts(eventId: string, targetId: string): Promise<number> {
    return this.prisma.deliveryAttempt.count({ where: { eventId, targetId } });
  }

  // --- Facts ---

  async listEventFacts(query: FactsQuery): Promise<EventFact[]> {
    const rows = await this.prisma.event.findMany({
      where: factsWhere(query),
      orderBy: FACTS_ORDER,
      take: query.limit,
      select: {
        id: true,
        tenantId: true,
        projectId: true,
        environmentId: true,
        webhookSourceId: true,
        payloadMetadata: true,
        createdAt: true,
      },
    });

    return rows.map((r) => ({
      id: r.id,
      organizationId: r.tenantId,
      projectId: r.projectId,
      environmentId: r.environmentId,
      sourceId: r.webhookSourceId,
      payloadBytes: (r.payloadMetadata as unknown as EventPayloadMetadata).sizeBytes,
      createdAt: r.createdAt,
    }));
  }

  async listAttemptFacts(query: FactsQuery): Promise<AttemptFact[]> {
    const rows = await this.prisma.deliveryAttempt.findMany({
      where: { ...factsWhere(query), tenantId: { not: null } },
      orderBy: FACTS_ORDER,
      take: query.limit,
      include: { event: { select: { projectId: true, environmentId: true, webhookSourceId: true } } },
    });

    return rows.map((r) => ({
      id: r.id,
      organizationId: r.tenantId!,
      eventId: r.eventId,
      targetId: r.targetId,
      projectId: r.event.projectId,
      environmentId: r.event.environmentId,
      sourceId: r.event.webhookSourceId,
      outboxRecordId: r.outboxRecordId,
      attemptNumber: r.attemptNumber,
      outcome: r.outcome,
      httpStatus: r.httpStatus,
      requestBytes: r.requestBytes,
      createdAt: r.createdAt,
    }));
  }

  // --- Dead-letter queue ---

  async createDeadLetterEvent(input: CreateDeadLetterEventInput): Promise<DeadLetterEventRecord> {
    const row = await this.prisma.deadLetterEvent.create({
      data: {
        tenantId: input.tenantId,
        eventId: input.eventId,
        targetId: input.targetId,
        reason: input.reason,
        attemptCount: input.attemptCount,
        lastErrorCategory: input.lastErrorCategory,
        lastAttemptId: input.lastAttemptId,
      },
    });

    return mapDeadLetter(row);
  }

  async getDeadLetterEvent(id: string): Promise<DeadLetterEventRecord | null> {
    const row = await this.prisma.deadLetterEvent.findUnique({ where: { id } });

    return row ? mapDeadLetter(row) : null;
  }

  async countDeadLetterEvents(tenantId: string, since: Date): Promise<number> {
    return this.prisma.deadLetterEvent.count({ where: { tenantId, createdAt: { gte: since } } });
  }

  async listDeadLetterEvents(tenantId: string, page: CursorPage): Promise<PaginatedResult<DeadLetterEventRecord>> {
    const limit = normalizePageLimit(page.limit);

    const rows = await this.prisma.deadLetterEvent.findMany({
      where: { tenantId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(page.cursor ? { cursor: { id: decodeCursor(page.cursor) }, skip: 1 } : {}),
    });

    await assertCursorNotStale(
      page.cursor,
      rows.length,
      async (id) => (await this.prisma.deadLetterEvent.findUnique({ where: { id }, select: { id: true } })) !== null,
    );

    return toPage(rows, limit, mapDeadLetter);
  }

  // --- Replay audit trail ---

  async recordReplay(record: Omit<ReplayRecord, "id" | "createdAt">): Promise<ReplayRecord> {
    const row = await this.prisma.replayRecord.create({
      data: {
        originalEventId: record.originalEventId,
        targetId: record.targetId,
        initiatedBy: record.initiatedBy,
        createdOutboxRecordId: record.createdOutboxRecordId,
      },
    });

    return mapReplay(row);
  }
}

/**
 * Prisma's `cursor` pagination silently returns zero rows both when there
 * are no more results AND when the anchor row named by the cursor has been
 * deleted since the cursor was issued — the caller can't tell "end of list"
 * from "this cursor is stale" apart, and treating the second as the first
 * truncates every older row. Only pay for the disambiguating lookup on the
 * (page.cursor set AND zero rows) path; the common case is unaffected.
 */
async function assertCursorNotStale(
  cursor: string | undefined,
  rowsLength: number,
  checkAnchorExists: (id: string) => Promise<boolean>,
): Promise<void> {
  if (!cursor || rowsLength > 0) return;

  if (!(await checkAnchorExists(decodeCursor(cursor)))) {
    throw new InvalidCursorError("Pagination cursor no longer exists; restart from the first page");
  }
}

export function toPage<TRow extends { id: string }, TDomain>(
  rows: TRow[],
  limit: number,
  mapper: (row: TRow) => TDomain,
): PaginatedResult<TDomain> {
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const items = pageRows.map(mapper);
  const nextCursor = hasMore && pageRows.length > 0 ? encodeCursor(pageRows[pageRows.length - 1]!.id) : null;

  return { items, nextCursor };
}
