import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { ControlPlaneRepository, HttpStatusCode } from "@pulsehook/core";
import { AuthorizationService } from "../common/auth/authorization.service";
import { CurrentPrincipal, RequireVerifiedEmail } from "../common/auth/auth.guard";
import type { Principal } from "../common/auth/principal";
import { requestMeta, type ContextRequest } from "../common/http/request-context";
import { PaginationQueryDto } from "../management/dto/management.dto";
import { toCursorPage } from "../management/management.controllers";
import {
  presentApiKey,
  presentAuditLog,
  presentEnvironment,
  presentPage,
  presentProject,
} from "../management/presenters";
import {
  AuditQueryDto,
  CreateApiKeyDto,
  CreateEnvironmentDto,
  CreateProjectDto,
  UpdateEnvironmentDto,
  UpdateProjectDto,
} from "./dto/tenancy.dto";
import { OrganizationService } from "./organization.service";

@ApiTags("projects")
@ApiBearerAuth()
@Controller("organizations/:org")
export class ProjectsController {
  constructor(
    private readonly organizations: OrganizationService,
    @Inject(ControlPlaneRepository) private readonly repo: ControlPlaneRepository,
    private readonly authz: AuthorizationService,
  ) {}

  @Get("projects")
  async list(@CurrentPrincipal() principal: Principal, @Param("org") org: string) {
    const { projects, environments } = await this.organizations.listProjects(
      principal,
      await this.organizations.resolveId(org),
    );

    return { items: projects.map((p) => presentProject(p, environments)) };
  }

  @Post("projects")
  async create(
    @CurrentPrincipal() principal: Principal,
    @Param("org") org: string,
    @Body() dto: CreateProjectDto,
    @Req() req: ContextRequest,
  ) {
    return presentProject(
      await this.organizations.createProject(principal, await this.organizations.resolveId(org), dto, requestMeta(req)),
    );
  }

  @Patch("projects/:project")
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param("org") org: string,
    @Param("project") project: string,
    @Body() dto: UpdateProjectDto,
    @Req() req: ContextRequest,
  ) {
    return presentProject(
      await this.organizations.updateProject(
        principal,
        await this.organizations.resolveId(org),
        project,
        dto,
        requestMeta(req),
      ),
    );
  }

  @Delete("projects/:project")
  @HttpCode(HttpStatusCode.NoContent)
  async remove(
    @CurrentPrincipal() principal: Principal,
    @Param("org") org: string,
    @Param("project") project: string,
    @Req() req: ContextRequest,
  ): Promise<void> {
    await this.organizations.deleteProject(
      principal,
      await this.organizations.resolveId(org),
      project,
      requestMeta(req),
    );
  }

  @Post("projects/:project/environments")
  async createEnvironment(
    @CurrentPrincipal() principal: Principal,
    @Param("org") org: string,
    @Param("project") project: string,
    @Body() dto: CreateEnvironmentDto,
    @Req() req: ContextRequest,
  ) {
    return presentEnvironment(
      await this.organizations.createEnvironment(
        principal,
        await this.organizations.resolveId(org),
        project,
        dto,
        requestMeta(req),
      ),
    );
  }

  @Patch("environments/:environmentId")
  async updateEnvironment(
    @CurrentPrincipal() principal: Principal,
    @Param("org") org: string,
    @Param("environmentId") environmentId: string,
    @Body() dto: UpdateEnvironmentDto,
    @Req() req: ContextRequest,
  ) {
    return presentEnvironment(
      await this.organizations.updateEnvironment(
        principal,
        await this.organizations.resolveId(org),
        environmentId,
        dto,
        requestMeta(req),
      ),
    );
  }

  @Delete("environments/:environmentId")
  @HttpCode(HttpStatusCode.NoContent)
  async deleteEnvironment(
    @CurrentPrincipal() principal: Principal,
    @Param("org") org: string,
    @Param("environmentId") environmentId: string,
    @Req() req: ContextRequest,
  ): Promise<void> {
    await this.organizations.deleteEnvironment(
      principal,
      await this.organizations.resolveId(org),
      environmentId,
      requestMeta(req),
    );
  }

  @Get("api-keys")
  async listKeys(
    @CurrentPrincipal() principal: Principal,
    @Param("org") org: string,
    @Query() query: PaginationQueryDto,
  ) {
    return presentPage(
      await this.organizations.listApiKeys(
        principal,
        await this.organizations.resolveId(org),
        query.cursor,
        query.limit ?? 50,
      ),
      (k) => presentApiKey(k),
    );
  }

  @Post("api-keys")
  @RequireVerifiedEmail()
  @ApiOperation({ summary: "Create an API key. The key is returned in this response only; it is stored as a hash." })
  async createKey(
    @CurrentPrincipal() principal: Principal,
    @Param("org") org: string,
    @Body() dto: CreateApiKeyDto,
    @Req() req: ContextRequest,
  ) {
    const { apiKey, key } = await this.organizations.createApiKey(
      principal,
      await this.organizations.resolveId(org),
      dto,
      requestMeta(req),
    );

    return { ...presentApiKey(apiKey), key };
  }

  @Delete("api-keys/:keyId")
  @HttpCode(HttpStatusCode.NoContent)
  @ApiOperation({ summary: "Revoke an API key; it is refused from the next request" })
  async revokeKey(
    @CurrentPrincipal() principal: Principal,
    @Param("org") org: string,
    @Param("keyId") keyId: string,
    @Req() req: ContextRequest,
  ): Promise<void> {
    await this.organizations.revokeApiKey(principal, await this.organizations.resolveId(org), keyId, requestMeta(req));
  }

  @Get("audit-logs")
  @ApiOperation({ summary: "The organization's audit log (owners and admins)" })
  async audit(@CurrentPrincipal() principal: Principal, @Param("org") org: string, @Query() query: AuditQueryDto) {
    const organizationId = await this.organizations.resolveId(org);

    await this.authz.require(principal, organizationId, "audit:read");

    return presentPage(
      await this.repo.listAuditLogs(
        { organizationId, ...(query.action ? { actions: [query.action] } : {}) },
        toCursorPage(query),
      ),
      presentAuditLog,
    );
  }
}
