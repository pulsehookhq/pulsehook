import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { DEFAULT_PAGE_SIZE, type CursorPage, TenantStatus, DeliveryOrigin, HttpStatusCode } from "@pulsehook/core";
import { CurrentPrincipal, RequireVerifiedEmail } from "../common/auth/auth.guard";
import type { Principal } from "../common/auth/principal";
import { requestMeta, type ContextRequest } from "../common/http/request-context";
import { OrganizationService } from "../tenancy/organization.service";
import {
  CreateSourceDto,
  CreateTargetDto,
  CreateTenantDto,
  EventListQueryDto,
  PaginationQueryDto,
  ReplayDto,
  ScopedListQueryDto,
  UpdateSourceDto,
  UpdateTargetDto,
  UpdateTenantDto,
} from "./dto/management.dto";
import { ManagementService } from "./management.service";
import {
  presentAttempt,
  presentDeadLetter,
  presentEvent,
  presentPage,
  presentSource,
  presentTarget,
  presentTenant,
} from "./presenters";

export function toCursorPage(query: PaginationQueryDto): CursorPage {
  return { cursor: query.cursor, limit: query.limit ?? DEFAULT_PAGE_SIZE };
}

/**
 * The original tenant-id routes (operators, the dashboard's operator console,
 * scripts). They accept a slug or an id and authorize every principal kind
 * through the same permission table as the /organizations routes.
 */
@ApiTags("tenants")
@ApiBearerAuth()
@Controller("tenants")
export class TenantsController {
  constructor(
    private readonly management: ManagementService,
    private readonly organizations: OrganizationService,
  ) {}

  @Post()
  @ApiOperation({ summary: "Create a tenant (operators); it runs under the platform's configured limits" })
  async create(@CurrentPrincipal() principal: Principal, @Body() dto: CreateTenantDto, @Req() req: ContextRequest) {
    return presentTenant(await this.organizations.createUnmanaged(principal, dto.name, requestMeta(req)));
  }

  @Get()
  @ApiOperation({ summary: "List tenants visible to the caller" })
  async list(@CurrentPrincipal() principal: Principal, @Query() query: PaginationQueryDto) {
    return presentPage(await this.management.listTenants(principal, toCursorPage(query)), presentTenant);
  }

  @Get(":tenantId")
  async get(@CurrentPrincipal() principal: Principal, @Param("tenantId") tenantId: string) {
    return presentTenant(await this.management.getTenant(principal, tenantId));
  }

  @Patch(":tenantId")
  @ApiOperation({
    summary: "Rename, or (operators) suspend/reactivate a tenant. Suspended tenants' webhooks are rejected with 403.",
  })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param("tenantId") tenantId: string,
    @Body() dto: UpdateTenantDto,
    @Req() req: ContextRequest,
  ) {
    const org = await this.management.getTenant(principal, tenantId);
    let result = org;

    if (dto.name !== undefined)
      result = await this.organizations.update(principal, org.id, { name: dto.name }, requestMeta(req));

    if (dto.status !== undefined) {
      result = await this.organizations.setStatus(
        principal,
        org.id,
        dto.status,
        dto.status === TenantStatus.Suspended ? "suspended by operator" : null,
        requestMeta(req),
      );
    }

    return presentTenant(result);
  }

  @Post(":tenantId/sources")
  @ApiOperation({ summary: "Register a webhook source. Generated signing secrets are returned only in this response." })
  async createSource(
    @CurrentPrincipal() principal: Principal,
    @Param("tenantId") tenantId: string,
    @Body() dto: CreateSourceDto,
    @Req() req: ContextRequest,
  ) {
    const { source, signingSecret } = await this.management.createSource(principal, tenantId, dto, requestMeta(req));

    return { ...presentSource(source), ...(signingSecret ? { signingSecret } : {}) };
  }

  @Get(":tenantId/sources")
  async listSources(
    @CurrentPrincipal() principal: Principal,
    @Param("tenantId") tenantId: string,
    @Query() query: ScopedListQueryDto,
  ) {
    return presentPage(
      await this.management.listSources(principal, tenantId, toCursorPage(query), scope(query)),
      presentSource,
    );
  }

  @Post(":tenantId/targets")
  async createTarget(
    @CurrentPrincipal() principal: Principal,
    @Param("tenantId") tenantId: string,
    @Body() dto: CreateTargetDto,
    @Req() req: ContextRequest,
  ) {
    return presentTarget(await this.management.createTarget(principal, tenantId, dto, requestMeta(req)));
  }

  @Get(":tenantId/targets")
  async listTargets(
    @CurrentPrincipal() principal: Principal,
    @Param("tenantId") tenantId: string,
    @Query() query: ScopedListQueryDto,
  ) {
    return presentPage(
      await this.management.listTargets(principal, tenantId, toCursorPage(query), scope(query)),
      presentTarget,
    );
  }

  @Get(":tenantId/events")
  @ApiOperation({ summary: "List events (metadata only — payloads are never included)" })
  async listEvents(
    @CurrentPrincipal() principal: Principal,
    @Param("tenantId") tenantId: string,
    @Query() query: EventListQueryDto,
  ) {
    return presentPage(
      await this.management.listEvents(principal, tenantId, toCursorPage(query), {
        ...scope(query),
        ...(query.status ? { status: query.status } : {}),
      }),
      presentEvent,
    );
  }

  @Get(":tenantId/dlq")
  @ApiOperation({ summary: "List dead-lettered deliveries" })
  async listDlq(
    @CurrentPrincipal() principal: Principal,
    @Param("tenantId") tenantId: string,
    @Query() query: PaginationQueryDto,
  ) {
    return presentPage(
      await this.management.listDeadLetters(principal, tenantId, toCursorPage(query)),
      presentDeadLetter,
    );
  }
}

export function scope(query: ScopedListQueryDto) {
  return {
    ...(query.projectId ? { projectId: query.projectId } : {}),
    ...(query.environmentId ? { environmentId: query.environmentId } : {}),
  };
}

@ApiTags("sources")
@ApiBearerAuth()
@Controller("sources")
export class SourcesController {
  constructor(private readonly management: ManagementService) {}

  @Get(":sourceId")
  async get(@CurrentPrincipal() principal: Principal, @Param("sourceId") sourceId: string) {
    return presentSource(await this.management.getSource(principal, sourceId));
  }

  @Patch(":sourceId")
  @ApiOperation({ summary: "Rename, or revoke (active=false) / reactivate a webhook source" })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param("sourceId") sourceId: string,
    @Body() dto: UpdateSourceDto,
    @Req() req: ContextRequest,
  ) {
    return presentSource(await this.management.updateSource(principal, sourceId, dto, requestMeta(req)));
  }
}

@ApiTags("targets")
@ApiBearerAuth()
@Controller("targets")
export class TargetsController {
  constructor(private readonly management: ManagementService) {}

  @Get(":targetId")
  async get(@CurrentPrincipal() principal: Principal, @Param("targetId") targetId: string) {
    return presentTarget(await this.management.getTarget(principal, targetId));
  }

  @Patch(":targetId")
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param("targetId") targetId: string,
    @Body() dto: UpdateTargetDto,
    @Req() req: ContextRequest,
  ) {
    return presentTarget(await this.management.updateTarget(principal, targetId, dto, requestMeta(req)));
  }

  @Delete(":targetId")
  @HttpCode(HttpStatusCode.NoContent)
  async remove(
    @CurrentPrincipal() principal: Principal,
    @Param("targetId") targetId: string,
    @Req() req: ContextRequest,
  ): Promise<void> {
    await this.management.deleteTarget(principal, targetId, requestMeta(req));
  }
}

@ApiTags("events")
@ApiBearerAuth()
@Controller("events")
export class EventsController {
  constructor(private readonly management: ManagementService) {}

  @Get(":eventId")
  async get(@CurrentPrincipal() principal: Principal, @Param("eventId") eventId: string) {
    return presentEvent(await this.management.getEvent(principal, eventId));
  }

  @Get(":eventId/attempts")
  async attempts(
    @CurrentPrincipal() principal: Principal,
    @Param("eventId") eventId: string,
    @Query() query: PaginationQueryDto,
  ) {
    return presentPage(await this.management.listAttempts(principal, eventId, toCursorPage(query)), presentAttempt);
  }

  @Get(":eventId/payload")
  @ApiOperation({ summary: "Decrypted payload (events:payload permission: owners and admins; audit-logged)" })
  async payload(
    @CurrentPrincipal() principal: Principal,
    @Param("eventId") eventId: string,
    @Req() req: ContextRequest,
  ) {
    return this.management.getDecryptedPayload(principal, eventId, requestMeta(req));
  }

  @Post(":eventId/replay")
  @RequireVerifiedEmail()
  @HttpCode(HttpStatusCode.Accepted)
  @ApiOperation({
    summary: "Replay an event to a target",
    description:
      "Creates a new outbox record and delivery job for the SAME event id. The original event and its delivery history " +
      "are not modified; the replay is recorded with the initiating principal and appears as new attempts flagged isReplay. " +
      "Requires the replay.enabled entitlement.",
  })
  async replay(
    @CurrentPrincipal() principal: Principal,
    @Param("eventId") eventId: string,
    @Body() dto: ReplayDto,
    @Req() req: ContextRequest,
  ) {
    return this.management.replayEvent(principal, eventId, dto.targetId, DeliveryOrigin.Replay, requestMeta(req));
  }
}

@ApiTags("dlq")
@ApiBearerAuth()
@Controller("dlq")
export class DeadLetterController {
  constructor(private readonly management: ManagementService) {}

  @Post(":deadLetterId/replay")
  @RequireVerifiedEmail()
  @HttpCode(HttpStatusCode.Accepted)
  async replay(
    @CurrentPrincipal() principal: Principal,
    @Param("deadLetterId") deadLetterId: string,
    @Req() req: ContextRequest,
  ) {
    return this.management.replayDeadLetter(principal, deadLetterId, requestMeta(req));
  }
}
