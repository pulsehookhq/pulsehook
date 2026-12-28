import { randomBytes } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { AppConfig } from "@pulsehook/config";
import {
  AuditAction,
  ControlEventName,
  GatewayFeature,
  GatewayLimit,
  NotFoundError,
  StorageRepository,
  ValidationError,
  type CursorPage,
  type DeliveryLogFilter,
  type DeliveryOutcome,
  type DeliveryTarget,
  type EventListFilter,
  type EventRecord,
  type Permission,
  type ScopeFilter,
  type Tenant,
  type WebhookSource,
  TenantStatus,
  DeliveryOrigin,
  type PlatformServices,
} from "@pulsehook/core";
import type { OutboxPublisher, RealtimeBus } from "@pulsehook/queue";
import type { EnvelopeEncryptionService } from "@pulsehook/security";
import { AuthorizationService } from "../common/auth/authorization.service";
import { auditActor, isPlatformAdmin, type Principal } from "../common/auth/principal";
import { OrganizationService, type RequestMeta } from "../tenancy/organization.service";
import { APP_CONFIG, ENCRYPTION, OUTBOX_PUBLISHER, PLATFORM_SERVICES, REALTIME_BUS, SOURCE_CACHE } from "../tokens";
import { SourceLookupCache } from "../ingestion/source-cache";
import type { CreateSourceDto, CreateTargetDto, UpdateSourceDto, UpdateTargetDto } from "./dto/management.dto";
import { validateCustomHeaders, validateDestinationUrl } from "./target-validation";

function origin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "<invalid-url>";
  }
}

/**
 * Data-plane resources managed through the API: sources, targets, events,
 * dead letters and replays. Every resource is looked up by id and then
 * authorized against its own organization (and project, for project-bound
 * keys) through AuthorizationService; a resource the principal can't see is
 * 404, never 403, so ids from other organizations can't be probed
 * (tenant isolation, spec §19, ADR-019).
 */
@Injectable()
export class ManagementService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(ENCRYPTION) private readonly encryption: EnvelopeEncryptionService,
    @Inject(OUTBOX_PUBLISHER) private readonly outbox: OutboxPublisher,
    @Inject(REALTIME_BUS) private readonly realtime: RealtimeBus,
    @Inject(PLATFORM_SERVICES) private readonly platform: PlatformServices,
    private readonly authz: AuthorizationService,
    private readonly organizations: OrganizationService,
    @Inject(SOURCE_CACHE) private readonly sourceCache: SourceLookupCache,
  ) {}

  private audit(
    principal: Principal,
    organizationId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    metadata: Record<string, unknown> | null,
    meta: RequestMeta,
  ) {
    return this.platform.audit.record({
      organizationId,
      actor: auditActor(principal),
      action,
      resourceType,
      resourceId,
      metadata,
      requestId: meta.requestId,
      ipAddress: meta.ipAddress ?? null,
    });
  }

  /** A project-bound key only sees its project; others see what they ask for. */
  private scopeFor(principal: Principal, filter: ScopeFilter): ScopeFilter {
    const restriction = this.authz.projectRestriction(principal);

    return restriction ? { ...filter, projectId: restriction } : filter;
  }

  /** Resolves an environment id into the (project, environment) scope a new source or target gets. */
  private async resolveScope(principal: Principal, organizationId: string, environmentId: string | undefined) {
    const restriction = this.authz.projectRestriction(principal);

    if (!environmentId) {
      if (restriction) throw new ValidationError("This API key is bound to a project; environmentId is required");

      return { projectId: null, environmentId: null };
    }

    const env = await this.organizations.ownedEnvironment(organizationId, environmentId);

    if (restriction && env.projectId !== restriction) throw new NotFoundError("Environment not found");

    return { projectId: env.projectId, environmentId: env.id };
  }

  // --- tenants (organizations) ---

  async listTenants(principal: Principal, page: CursorPage) {
    const visible = await this.authz.visibleOrganizationIds(principal);
    const platform = isPlatformAdmin(principal);

    if (visible === "*") {
      const result = await this.storage.listTenants(page);

      return {
        items: result.items.filter((t) => platform || t.status !== TenantStatus.Deleted),
        nextCursor: result.nextCursor,
      };
    }

    const tenants = await this.storage.getTenants(visible);

    return {
      items: tenants.filter((t) => platform || t.status !== TenantStatus.Deleted),
      nextCursor: null,
    };
  }

  async getTenant(
    principal: Principal,
    tenantId: string,
    permission: Permission = "organization:read",
  ): Promise<Tenant> {
    const id = await this.organizations.resolveId(tenantId).catch(() => tenantId);

    return (await this.authz.require(principal, id, permission)).organization;
  }

  // --- sources ---

  async createSource(principal: Principal, tenantId: string, dto: CreateSourceDto, meta: RequestMeta = {}) {
    const org = await this.getTenant(principal, tenantId, "sources:write");
    const scope = await this.resolveScope(principal, org.id, dto.environmentId);

    await this.platform.entitlements.assertWithinLimit(
      org.id,
      GatewayLimit.Sources,
      await this.storage.countWebhookSources(org.id),
    );

    const generated = dto.secret === undefined;
    const secret = generated ? randomBytes(32).toString("base64url") : dto.secret!;

    const source = await this.storage.createWebhookSource({
      tenantId: org.id,
      ...scope,
      provider: dto.provider,
      name: dto.name,
      secretCiphertext: this.encryption.encrypt(Buffer.from(secret, "utf8")),
      allowedEventTypes: dto.allowedEventTypes ?? null,
    });

    await this.audit(
      principal,
      org.id,
      AuditAction.SourceCreated,
      "webhook_source",
      source.id,
      { provider: source.provider, name: source.name, environmentId: scope.environmentId },
      meta,
    );

    // The secret is returned exactly once, at creation, and only if we generated it.
    return { source, signingSecret: generated ? secret : undefined };
  }

  async getSource(
    principal: Principal,
    sourceId: string,
    permission: Permission = "sources:read",
  ): Promise<WebhookSource> {
    const source = await this.storage.getWebhookSource(sourceId);

    if (!source) throw new NotFoundError("Source not found");

    await this.authz
      .require(principal, source.tenantId, permission, { projectId: source.projectId })
      .catch((err: unknown) => {
        throw err instanceof NotFoundError ? new NotFoundError("Source not found") : err;
      });

    return source;
  }

  async listSources(principal: Principal, tenantId: string, page: CursorPage, filter: ScopeFilter = {}) {
    const org = await this.getTenant(principal, tenantId, "sources:read");

    return this.storage.listWebhookSources(org.id, page, this.scopeFor(principal, filter));
  }

  async updateSource(principal: Principal, sourceId: string, dto: UpdateSourceDto, meta: RequestMeta = {}) {
    const source = await this.getSource(principal, sourceId, "sources:write");
    const updated = await this.storage.updateWebhookSource(source.id, dto);

    // This process forgets the source at once, so the next webhook sees the change; the other processes are told
    // over the control bus (and their TTL bounds a lost message).
    this.sourceCache.evictSource(source.id);
    await this.platform.policy.invalidate(source.tenantId, ControlEventName.SourceUpdated, source.id);

    const action =
      dto.active === false && source.active
        ? AuditAction.SourceRevoked
        : dto.active === true && !source.active
          ? AuditAction.SourceReactivated
          : AuditAction.SourceUpdated;

    await this.audit(
      principal,
      source.tenantId,
      action,
      "webhook_source",
      source.id,
      { fields: Object.keys(dto) },
      meta,
    );

    return updated;
  }

  // --- targets ---

  async createTarget(
    principal: Principal,
    tenantId: string,
    dto: CreateTargetDto,
    meta: RequestMeta = {},
  ): Promise<DeliveryTarget> {
    const org = await this.getTenant(principal, tenantId, "targets:write");
    const scope = await this.resolveScope(principal, org.id, dto.environmentId);

    await this.platform.entitlements.assertWithinLimit(
      org.id,
      GatewayLimit.Targets,
      await this.storage.countDeliveryTargets(org.id),
    );

    const target = await this.storage.createDeliveryTarget({
      tenantId: org.id,
      ...scope,
      name: dto.name,
      destinationUrl: validateDestinationUrl(dto.destinationUrl, this.config.delivery.allowInsecureHttp),
      timeoutMs: dto.timeoutMs,
      rateLimitPerSec: dto.rateLimitPerSec ?? null,
      retryPolicyOverride: dto.retryPolicyOverride ?? null,
      headersCiphertext: this.encryptHeaders(dto.headers),
    });

    await this.audit(
      principal,
      org.id,
      AuditAction.TargetCreated,
      "delivery_target",
      target.id,
      { name: target.name, destination: origin(target.destinationUrl), environmentId: scope.environmentId },
      meta,
    );

    return target;
  }

  async getTarget(
    principal: Principal,
    targetId: string,
    permission: Permission = "targets:read",
  ): Promise<DeliveryTarget> {
    const target = await this.storage.getDeliveryTarget(targetId);

    if (!target) throw new NotFoundError("Target not found");

    await this.authz
      .require(principal, target.tenantId, permission, { projectId: target.projectId })
      .catch((err: unknown) => {
        throw err instanceof NotFoundError ? new NotFoundError("Target not found") : err;
      });

    return target;
  }

  async listTargets(principal: Principal, tenantId: string, page: CursorPage, filter: ScopeFilter = {}) {
    const org = await this.getTenant(principal, tenantId, "targets:read");

    return this.storage.listDeliveryTargets(org.id, page, this.scopeFor(principal, filter));
  }

  async updateTarget(
    principal: Principal,
    targetId: string,
    dto: UpdateTargetDto,
    meta: RequestMeta = {},
  ): Promise<DeliveryTarget> {
    const target = await this.getTarget(principal, targetId, "targets:write");

    const updated = await this.storage.updateDeliveryTarget(targetId, {
      name: dto.name,
      active: dto.active,
      timeoutMs: dto.timeoutMs,
      ...(dto.rateLimitPerSec !== undefined ? { rateLimitPerSec: dto.rateLimitPerSec } : {}),
      ...(dto.destinationUrl !== undefined
        ? { destinationUrl: validateDestinationUrl(dto.destinationUrl, this.config.delivery.allowInsecureHttp) }
        : {}),
      ...(dto.retryPolicyOverride !== undefined ? { retryPolicyOverride: dto.retryPolicyOverride } : {}),
      ...(dto.headers !== undefined ? { headersCiphertext: this.encryptHeaders(dto.headers) } : {}),
    });

    await this.audit(
      principal,
      target.tenantId,
      AuditAction.TargetUpdated,
      "delivery_target",
      targetId,
      { fields: Object.keys(dto) },
      meta,
    );

    if (dto.destinationUrl !== undefined && updated.destinationUrl !== target.destinationUrl) {
      // Origins only: paths and queries can carry tokens.
      await this.audit(
        principal,
        target.tenantId,
        AuditAction.TargetUrlChanged,
        "delivery_target",
        targetId,
        { from: origin(target.destinationUrl), to: origin(updated.destinationUrl) },
        meta,
      );
    }

    if (dto.headers !== undefined) {
      await this.audit(
        principal,
        target.tenantId,
        AuditAction.TargetCredentialsChanged,
        "delivery_target",
        targetId,
        { headerNames: Object.keys(dto.headers).map((h) => h.toLowerCase()) },
        meta,
      );
    }

    return updated;
  }

  async deleteTarget(principal: Principal, targetId: string, meta: RequestMeta = {}): Promise<void> {
    const target = await this.getTarget(principal, targetId, "targets:write");

    await this.storage.deleteDeliveryTarget(targetId);

    await this.audit(
      principal,
      target.tenantId,
      AuditAction.TargetDeleted,
      "delivery_target",
      targetId,
      { name: target.name },
      meta,
    );
  }

  // --- events ---

  async getEvent(principal: Principal, eventId: string, permission: Permission = "events:read"): Promise<EventRecord> {
    const event = await this.storage.getEvent(eventId);

    if (!event) throw new NotFoundError("Event not found");

    await this.authz
      .require(principal, event.tenantId, permission, { projectId: event.projectId })
      .catch((err: unknown) => {
        throw err instanceof NotFoundError ? new NotFoundError("Event not found") : err;
      });

    return event;
  }

  async listEvents(principal: Principal, tenantId: string, page: CursorPage, filter: EventListFilter = {}) {
    const org = await this.getTenant(principal, tenantId, "events:read");

    return this.storage.listEvents(org.id, page, { ...filter, ...this.scopeFor(principal, filter) });
  }

  async listDeadLetters(principal: Principal, tenantId: string, page: CursorPage) {
    const org = await this.getTenant(principal, tenantId, "events:read");

    return this.storage.listDeadLetterEvents(org.id, page);
  }

  /**
   * The organization-wide delivery log. A project- or environment-scoped view (and any project-bound key) is
   * confined to the targets in that scope, since an attempt only knows its target. Reading needs `events:read`,
   * the same permission as the per-event attempts it aggregates.
   */
  async listDeliveryLogs(
    principal: Principal,
    tenantId: string,
    page: CursorPage,
    query: { result?: "failures"; outcome?: DeliveryOutcome; targetId?: string } & ScopeFilter,
  ) {
    const org = await this.getTenant(principal, tenantId, "events:read");
    const scope = this.scopeFor(principal, query);

    const filter: DeliveryLogFilter = {
      ...(query.outcome ? { outcome: query.outcome } : {}),
      ...(query.result ? { result: query.result } : {}),
      ...(query.targetId ? { targetId: query.targetId } : {}),
    };

    if (scope.projectId || scope.environmentId) {
      const targets = await this.storage.listDeliveryTargets(org.id, { limit: 200 }, scope);

      filter.targetIds = targets.items.map((t) => t.id);
    }

    return this.storage.listTenantDeliveryAttempts(org.id, page, filter);
  }

  async listAttempts(principal: Principal, eventId: string, page: CursorPage) {
    const event = await this.getEvent(principal, eventId);

    return this.storage.listDeliveryAttempts(event.id, page);
  }

  /** Decrypted payloads are never part of ordinary listings; viewing one is a separate, audited permission (spec §18, §20). */
  async getDecryptedPayload(principal: Principal, eventId: string, meta: RequestMeta = {}) {
    const event = await this.getEvent(principal, eventId, "events:payload");
    const plaintext = this.encryption.decrypt(event.payloadCiphertext);

    await this.audit(principal, event.tenantId, AuditAction.EventPayloadViewed, "event", eventId, null, meta);

    return {
      eventId: event.id,
      contentType: event.payloadMetadata.contentType,
      sizeBytes: plaintext.length,
      bodyBase64: plaintext.toString("base64"),
    };
  }

  // --- replay ---

  async replayEvent(
    principal: Principal,
    eventId: string,
    targetId: string,
    origin: Exclude<DeliveryOrigin, "ingest"> = DeliveryOrigin.Replay,
    meta: RequestMeta = {},
  ) {
    const event = await this.getEvent(principal, eventId, "replay:write");

    await this.platform.entitlements.assertFeature(event.tenantId, GatewayFeature.Replay);
    const target = await this.storage.getDeliveryTarget(targetId);

    if (!target || target.tenantId !== event.tenantId || target.environmentId !== event.environmentId) {
      throw new ValidationError(
        "targetId must reference a delivery target in the event's organization and environment",
      );
    }

    if (!target.active) {
      throw new ValidationError("Cannot replay to an inactive target");
    }

    // The audit record is written BEFORE the durable writes, so a crash
    // between them still leaves a record of who requested what.
    await this.audit(
      principal,
      event.tenantId,
      origin === DeliveryOrigin.DlqReplay ? AuditAction.DlqReplayTriggered : AuditAction.ReplayTriggered,
      "event",
      event.id,
      { targetId, origin },
      meta,
    );

    // A new outbox row → a new BullMQ job id → a new delivery chain. The
    // original event and its attempt history are never modified (spec §17).
    const outboxRecord = await this.storage.createReplayOutboxRecord(event.id, target.id, origin);

    const replay = await this.storage.recordReplay({
      originalEventId: event.id,
      targetId: target.id,
      initiatedBy: principal.name,
      createdOutboxRecordId: outboxRecord.id,
    });

    const { published } = await this.outbox.publishRecords([outboxRecord]);

    await this.realtime.publish({
      type: "event.replayed",
      tenantId: event.tenantId,
      eventId: event.id,
      targetId: target.id,
      initiatedBy: principal.name,
      at: new Date().toISOString(),
    });

    return {
      replayId: replay.id,
      eventId: event.id,
      targetId: target.id,
      outboxRecordId: outboxRecord.id,
      queued: published === 1,
    };
  }

  async replayDeadLetter(principal: Principal, deadLetterId: string, meta: RequestMeta = {}) {
    const dlq = await this.storage.getDeadLetterEvent(deadLetterId);

    if (!dlq || !(await this.authz.access(principal, dlq.tenantId)))
      throw new NotFoundError("Dead-letter entry not found");

    return this.replayEvent(principal, dlq.eventId, dlq.targetId, DeliveryOrigin.DlqReplay, meta);
  }

  private encryptHeaders(headers: Record<string, string> | undefined) {
    if (headers === undefined || Object.keys(headers).length === 0) return null;

    const validated = validateCustomHeaders(headers);

    return this.encryption.encrypt(Buffer.from(JSON.stringify(validated), "utf8"));
  }
}
