import type {
  AttemptFact,
  DeliveryOrigin,
  DeadLetterEventRecord,
  DeliveryAttemptRecord,
  DeliveryTarget,
  EventFact,
  EventRecord,
  FactsQuery,
  OutboxRecord,
  ReplayRecord,
  Tenant,
  WebhookSource,
  WebhookSourceSecret,
} from "./entities";
import type {
  CreateDeadLetterEventInput,
  CreateDeliveryAttemptInput,
  CreateDeliveryTargetInput,
  CreateEventInput,
  CreateTenantInput,
  CreateWebhookSourceInput,
  DeliveryLogFilter,
  EventListFilter,
  ResourceScopeFilter,
  ScopeFilter,
  TenantPatch,
  UpdateDeliveryTargetInput,
  UpdateWebhookSourceInput,
} from "./dto";
import type { CursorPage, PaginatedResult } from "./pagination";
import type { CircuitBreakerState } from "./circuit-breaker-policy";

/**
 * The single domain-facing storage port. Business services (apps/api,
 * apps/worker) depend ONLY on this abstraction — never on PrismaClient,
 * Prisma model types, Mongoose Models, or Mongoose connections directly
 * (spec §4.1, docs/architecture.md ADR-007/ADR-008).
 *
 * Exactly one concrete implementation is bound at bootstrap, chosen by
 * `@pulsehook/config`'s `DatabaseDriver` resolution over `DATABASE_URL`.
 *
 * Guarantee notes:
 * - `createEventWithOutbox` MUST be atomic with respect to the event row and
 *   its outbox rows within whatever transactional primitive the underlying
 *   database offers. For PostgreSQL this is a real multi-statement ACID
 *   transaction. For MongoDB this is a single multi-document transaction
 *   scoped to one replica-set session (see the Mongo adapter for exact
 *   guarantees and docs/architecture.md ADR-008 for what is and is not
 *   promised across the two drivers).
 * - No method here provides exactly-once semantics. The system is
 *   documented end-to-end as at-least-once (docs/architecture.md ADR-017).
 */
export abstract class StorageRepository {
  // --- Tenants ---
  abstract createTenant(input: CreateTenantInput): Promise<Tenant>;
  abstract getTenant(id: string): Promise<Tenant | null>;
  /** Batch lookup, for callers that would otherwise fetch N tenants one at a time; order is not guaranteed. */
  abstract getTenants(ids: string[]): Promise<Tenant[]>;
  abstract updateTenant(id: string, patch: TenantPatch): Promise<Tenant>;
  abstract listTenants(page: CursorPage): Promise<PaginatedResult<Tenant>>;

  // --- Webhook sources ---
  abstract createWebhookSource(input: CreateWebhookSourceInput): Promise<WebhookSource>;
  abstract getWebhookSource(id: string): Promise<WebhookSource | null>;
  abstract getWebhookSourceSecret(id: string): Promise<WebhookSourceSecret | null>;
  abstract updateWebhookSource(id: string, patch: UpdateWebhookSourceInput): Promise<WebhookSource>;
  abstract listWebhookSources(
    tenantId: string,
    page: CursorPage,
    filter?: ScopeFilter,
  ): Promise<PaginatedResult<WebhookSource>>;
  abstract countWebhookSources(tenantId: string, filter?: ResourceScopeFilter): Promise<number>;

  // --- Delivery targets ---
  abstract createDeliveryTarget(input: CreateDeliveryTargetInput): Promise<DeliveryTarget>;
  abstract getDeliveryTarget(id: string): Promise<DeliveryTarget | null>;
  abstract updateDeliveryTarget(id: string, patch: UpdateDeliveryTargetInput): Promise<DeliveryTarget>;
  abstract deleteDeliveryTarget(id: string): Promise<void>;
  abstract listDeliveryTargets(
    tenantId: string,
    page: CursorPage,
    filter?: ScopeFilter,
  ): Promise<PaginatedResult<DeliveryTarget>>;
  abstract countDeliveryTargets(tenantId: string, filter?: ResourceScopeFilter): Promise<number>;
  abstract listActiveDeliveryTargets(tenantId: string): Promise<DeliveryTarget[]>;
  abstract updateCircuitBreakerSnapshot(targetId: string, state: CircuitBreakerState): Promise<void>;

  // --- Events + transactional outbox ---
  /**
   * Persists the event, one outbox row per currently-active delivery target
   * of the event's environment (null matches null: unscoped sources fan out
   * to unscoped targets), atomically.
   * Returns null instead of throwing when
   * `idempotencyKey` already exists for the tenant (caller — the ingestion
   * service — treats this as "already accepted", per spec §7's documented
   * at-least-once/idempotent-ingestion contract; Redis is the fast-path
   * dedup check, this is the durable backstop via a unique index).
   */
  abstract createEventWithOutbox(
    input: CreateEventInput,
  ): Promise<{ event: EventRecord; outboxRecords: OutboxRecord[] } | null>;
  abstract getEvent(id: string): Promise<EventRecord | null>;
  /** Batch lookup, for callers that would otherwise fetch N events one at a time; order is not guaranteed. */
  abstract getEvents(ids: string[]): Promise<EventRecord[]>;
  abstract getEventByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<EventRecord | null>;
  abstract listEvents(
    tenantId: string,
    page: CursorPage,
    filter?: EventListFilter,
  ): Promise<PaginatedResult<EventRecord>>;
  /** Event counts by processing status for events received since `since` (dashboard overview). */
  abstract countEventsByStatus(tenantId: string, since: Date): Promise<Record<string, number>>;
  abstract updateEventStatus(id: string, status: EventRecord["status"]): Promise<void>;
  /**
   * Retention: permanently deletes up to `limit` of a tenant's events created before `before`, with their outbox
   * rows, delivery attempts, dead letters and replay records. Only events that have finished (`delivered`, `failed`,
   * `dead_lettered`) are eligible: one still in flight is never removed. A caller that derives anything from these
   * rows (`listEventFacts`) must purge behind its own progress. Returns how many events were deleted, so a caller can
   * loop until a batch comes back short.
   */
  abstract purgeEvents(tenantId: string, before: Date, limit: number): Promise<number>;

  // --- Outbox publisher (worker) ---
  /**
   * Atomically claims up to `limit` pending rows so concurrent worker
   * replicas don't hand the same row to two enqueue attempts; a claim that's
   * never published or released expires on its own (implementation-defined
   * timeout) rather than stranding the row.
   */
  abstract fetchPendingOutboxBatch(limit: number): Promise<OutboxRecord[]>;
  /** Releases a claim taken by fetchPendingOutboxBatch, e.g. after an enqueue failure, so the row is retried sooner. */
  abstract releaseOutboxClaim(id: string): Promise<void>;
  abstract markOutboxPublished(id: string): Promise<void>;
  /**
   * The ingest fast path's settlement, in ONE transaction: marks the outbox rows published and, when `queueEvent`,
   * moves the event `received` -> `queued`. The status change is conditional: an event a worker has already moved
   * on (`delivering`, `delivered`, ...) is never taken back to `queued`. Saves a commit per webhook over marking the
   * row and the event separately, and closes that race.
   */
  abstract markPublishedAndQueued(eventId: string, outboxIds: string[], queueEvent: boolean): Promise<void>;
  abstract markOutboxFailed(id: string, error: string): Promise<void>;
  abstract createReplayOutboxRecord(
    eventId: string,
    targetId: string,
    origin: Exclude<DeliveryOrigin, "ingest">,
  ): Promise<OutboxRecord>;

  // --- Delivery attempts ---
  abstract createDeliveryAttempt(input: CreateDeliveryAttemptInput): Promise<DeliveryAttemptRecord>;
  abstract listDeliveryAttempts(eventId: string, page: CursorPage): Promise<PaginatedResult<DeliveryAttemptRecord>>;
  /**
   * Every delivery attempt of one tenant, newest first (the delivery log). Rows written before tenant capture have
   * no tenant and are not listed; the per-event listing still shows them.
   */
  abstract listTenantDeliveryAttempts(
    tenantId: string,
    page: CursorPage,
    filter?: DeliveryLogFilter,
  ): Promise<PaginatedResult<DeliveryAttemptRecord>>;
  abstract countDeliveryAttempts(eventId: string, targetId: string): Promise<number>;

  // --- Facts, in creation order (ADR-027) ---
  /** Events created at or before `until` and after `after`, oldest first, across all tenants. */
  abstract listEventFacts(query: FactsQuery): Promise<EventFact[]>;
  /** Delivery attempts the same way, with the event's scope; rows written before tenant capture are skipped. */
  abstract listAttemptFacts(query: FactsQuery): Promise<AttemptFact[]>;

  // --- Dead-letter queue ---
  abstract createDeadLetterEvent(input: CreateDeadLetterEventInput): Promise<DeadLetterEventRecord>;
  abstract getDeadLetterEvent(id: string): Promise<DeadLetterEventRecord | null>;
  abstract countDeadLetterEvents(tenantId: string, since: Date): Promise<number>;
  abstract listDeadLetterEvents(tenantId: string, page: CursorPage): Promise<PaginatedResult<DeadLetterEventRecord>>;

  // --- Replay audit trail ---
  abstract recordReplay(record: Omit<ReplayRecord, "id" | "createdAt">): Promise<ReplayRecord>;

  // --- Lifecycle / health ---
  /** Opens the underlying connection(s). Called once at bootstrap. */
  abstract connect(): Promise<void>;
  /** Closes the underlying connection(s) for graceful shutdown. */
  abstract disconnect(): Promise<void>;
  /** Cheap connectivity probe used by GET /ready. Must not throw for expected transient states — return false instead. */
  abstract ping(): Promise<boolean>;
}
