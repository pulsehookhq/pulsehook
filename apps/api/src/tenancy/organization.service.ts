import { randomBytes } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { AppConfig } from "@pulsehook/config";
import {
  AccessRules,
  AuditAction,
  AuthorizationError,
  ConflictError,
  ControlEventName,
  GatewayLimit,
  ControlPlaneRepository,
  NotFoundError,
  StorageRepository,
  isValidSlug,
  slugify,
  type PlatformServices,
  type Tenant,
  TenantStatus,
  ValidationError,
  MS_PER_DAY,
  PrincipalKind,
  EnvironmentType,
} from "@pulsehook/core";
import type { PulseHookMetrics } from "@pulsehook/observability";
import { generateApiKey } from "@pulsehook/security";
import { AuthorizationService } from "../common/auth/authorization.service";
import { auditActor, isPlatformAdmin, type Principal } from "../common/auth/principal";
import { ACCESS_RULES, APP_CONFIG, METRICS, PLATFORM_SERVICES } from "../tokens";

export interface RequestMeta {
  requestId?: string;
  ipAddress?: string | null;
}

/**
 * Organizations and everything owned by them on the control plane:
 * projects, environments and customer API keys (ADR-019). Every method authorizes through AuthorizationService and
 * records an audit entry for each change.
 */
@Injectable()
export class OrganizationService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(ControlPlaneRepository) private readonly repo: ControlPlaneRepository,
    @Inject(PLATFORM_SERVICES) private readonly platform: PlatformServices,
    @Inject(METRICS) private readonly metrics: PulseHookMetrics,
    @Inject(ACCESS_RULES) private readonly rules: AccessRules,
    private readonly authz: AuthorizationService,
  ) {}

  /** Resolves `:org` (a slug or an id) to an organization id without revealing anything; authorization comes next. */
  async resolveId(slugOrId: string): Promise<string> {
    const bySlug = isValidSlug(slugOrId) ? await this.repo.getOrganizationBySlug(slugOrId) : null;

    if (bySlug) return bySlug.id;

    const byId = await this.storage.getTenant(slugOrId);

    if (byId) return byId.id;

    throw new NotFoundError("Organization not found");
  }

  audit(
    principal: Principal,
    organizationId: string | null,
    action: string,
    resourceType: string,
    resourceId: string | null,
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

  async uniqueSlug(base: string): Promise<string> {
    const root = slugify(base);

    if (!(await this.repo.getOrganizationBySlug(root))) return root;

    for (let i = 0; i < 5; i++) {
      const candidate = `${root.slice(0, 40)}-${randomBytes(3).toString("hex")}`;

      if (!(await this.repo.getOrganizationBySlug(candidate))) return candidate;
    }

    throw new ConflictError("Could not allocate an organization slug; choose one explicitly");
  }

  // --- organizations ---

  /**
   * The original operator route (POST /tenants): an organization created by
   * an operator; it runs under the limits the limits provider returns (the
   * platform's configured limits in the open build).
   */
  async createUnmanaged(principal: Principal, name: string, meta: RequestMeta = {}): Promise<Tenant> {
    if (!isPlatformAdmin(principal)) throw new AuthorizationError("Only all-tenant admin keys can create tenants");

    const org = await this.storage.createTenant({ name, slug: await this.uniqueSlug(name) });

    await this.audit(
      principal,
      org.id,
      AuditAction.OrganizationCreated,
      "organization",
      org.id,
      { name: org.name, slug: org.slug, managed: false },
      meta,
    );

    return org;
  }

  async get(principal: Principal, organizationId: string) {
    return (await this.authz.require(principal, organizationId, "organization:read")).organization;
  }

  async update(
    principal: Principal,
    organizationId: string,
    input: { name?: string },
    meta: RequestMeta = {},
  ): Promise<Tenant> {
    await this.authz.require(principal, organizationId, "organization:write");

    const updated = await this.storage.updateTenant(organizationId, {
      ...(input.name !== undefined ? { name: input.name } : {}),
    });

    await this.audit(
      principal,
      organizationId,
      AuditAction.OrganizationUpdated,
      "organization",
      organizationId,
      { fields: Object.keys(input) },
      meta,
    );

    return updated;
  }

  /**
   * Suspension and reactivation: platform administrators through the
   * platform API; operator keys through the original tenant route.
   */
  async setStatus(
    principal: Principal,
    organizationId: string,
    status: "active" | "suspended",
    reason: string | null,
    meta: RequestMeta = {},
  ): Promise<Tenant> {
    if (principal.kind === PrincipalKind.Operator) {
      await this.authz.require(principal, organizationId, "organization:write");
    } else if (!isPlatformAdmin(principal)) {
      throw new AuthorizationError("Only PulseHook administrators can suspend or reactivate an organization");
    }

    const org = await this.storage.getTenant(organizationId);

    if (!org || org.status === TenantStatus.Deleted) throw new NotFoundError("Organization not found");

    const updated = await this.storage.updateTenant(organizationId, {
      status,
      statusReason: status === TenantStatus.Suspended ? reason : null,
    });

    await this.platform.policy.invalidate(
      organizationId,
      status === TenantStatus.Suspended
        ? ControlEventName.OrganizationSuspended
        : ControlEventName.OrganizationReactivated,
    );

    if (org.status !== status) {
      await this.audit(
        principal,
        organizationId,
        status === TenantStatus.Suspended ? AuditAction.OrganizationSuspended : AuditAction.OrganizationReactivated,
        "organization",
        organizationId,
        { reason },
        meta,
      );
    }

    return updated;
  }

  // --- projects and environments ---

  async listProjects(principal: Principal, organizationId: string) {
    await this.authz.require(principal, organizationId, "projects:read");
    const restriction = this.authz.projectRestriction(principal);

    const [projects, environments] = await Promise.all([
      this.repo.listProjects(organizationId),
      this.repo.listEnvironments(organizationId),
    ]);

    return {
      projects: restriction ? projects.filter((p) => p.id === restriction) : projects,
      environments: restriction ? environments.filter((e) => e.projectId === restriction) : environments,
    };
  }

  async createProject(
    principal: Principal,
    organizationId: string,
    input: { name: string; slug?: string },
    meta: RequestMeta = {},
  ) {
    await this.authz.require(principal, organizationId, "projects:write");

    await this.platform.entitlements.assertWithinLimit(
      organizationId,
      GatewayLimit.Projects,
      await this.repo.countProjects(organizationId),
    );

    const project = await this.repo.createProject({
      organizationId,
      name: input.name,
      slug: input.slug ?? slugify(input.name, "project"),
    });

    await this.audit(
      principal,
      organizationId,
      AuditAction.ProjectCreated,
      "project",
      project.id,
      { name: project.name, slug: project.slug },
      meta,
    );

    return project;
  }

  private async ownedProject(organizationId: string, projectId: string) {
    const project =
      (await this.repo.getProject(projectId)) ?? (await this.repo.getProjectBySlug(organizationId, projectId));

    if (!project || project.organizationId !== organizationId) throw new NotFoundError("Project not found");

    return project;
  }

  async updateProject(
    principal: Principal,
    organizationId: string,
    projectId: string,
    input: { name: string },
    meta: RequestMeta = {},
  ) {
    await this.authz.require(principal, organizationId, "projects:write");
    const project = await this.ownedProject(organizationId, projectId);
    const updated = await this.repo.updateProject(project.id, { name: input.name });

    await this.audit(
      principal,
      organizationId,
      AuditAction.ProjectUpdated,
      "project",
      project.id,
      { name: input.name },
      meta,
    );

    return updated;
  }

  /** Refused while sources or targets still belong to the project: deleting would orphan live integrations. */
  async deleteProject(principal: Principal, organizationId: string, projectId: string, meta: RequestMeta = {}) {
    await this.authz.require(principal, organizationId, "projects:write");
    const project = await this.ownedProject(organizationId, projectId);

    const [sources, targets] = await Promise.all([
      this.storage.countWebhookSources(organizationId, { projectId: project.id }),
      this.storage.countDeliveryTargets(organizationId, { projectId: project.id }),
    ]);

    if (sources + targets > 0) throw new ConflictError("Remove the project's sources and targets first");

    await this.repo.deleteProject(project.id);

    await this.audit(
      principal,
      organizationId,
      AuditAction.ProjectDeleted,
      "project",
      project.id,
      { slug: project.slug },
      meta,
    );
  }

  async createEnvironment(
    principal: Principal,
    organizationId: string,
    projectId: string,
    input: { name: string; slug?: string; type: EnvironmentType },
    meta: RequestMeta = {},
  ) {
    await this.authz.require(principal, organizationId, "projects:write");
    const project = await this.ownedProject(organizationId, projectId);

    await this.platform.entitlements.assertWithinLimit(
      organizationId,
      GatewayLimit.Environments,
      await this.repo.countEnvironments(organizationId),
    );

    const env = await this.repo.createEnvironment({
      organizationId,
      projectId: project.id,
      name: input.name,
      slug: input.slug ?? slugify(input.name, "env"),
      type: input.type,
    });

    await this.audit(
      principal,
      organizationId,
      AuditAction.EnvironmentCreated,
      "environment",
      env.id,
      { project: project.slug, slug: env.slug, type: env.type },
      meta,
    );

    return env;
  }

  async ownedEnvironment(organizationId: string, environmentId: string) {
    const env = await this.repo.getEnvironment(environmentId);

    if (!env || env.organizationId !== organizationId) throw new NotFoundError("Environment not found");

    return env;
  }

  async updateEnvironment(
    principal: Principal,
    organizationId: string,
    environmentId: string,
    input: { name?: string; type?: EnvironmentType },
    meta: RequestMeta = {},
  ) {
    await this.authz.require(principal, organizationId, "projects:write");
    const env = await this.ownedEnvironment(organizationId, environmentId);
    const updated = await this.repo.updateEnvironment(env.id, input);

    await this.audit(
      principal,
      organizationId,
      AuditAction.EnvironmentUpdated,
      "environment",
      env.id,
      { fields: Object.keys(input) },
      meta,
    );

    return updated;
  }

  async deleteEnvironment(principal: Principal, organizationId: string, environmentId: string, meta: RequestMeta = {}) {
    await this.authz.require(principal, organizationId, "projects:write");
    const env = await this.ownedEnvironment(organizationId, environmentId);

    const [sources, targets] = await Promise.all([
      this.storage.countWebhookSources(organizationId, { environmentId: env.id }),
      this.storage.countDeliveryTargets(organizationId, { environmentId: env.id }),
    ]);

    if (sources + targets > 0) throw new ConflictError("Remove the environment's sources and targets first");

    await this.repo.deleteEnvironment(env.id);

    await this.audit(
      principal,
      organizationId,
      AuditAction.EnvironmentDeleted,
      "environment",
      env.id,
      { slug: env.slug },
      meta,
    );
  }

  // --- API keys ---

  async listApiKeys(principal: Principal, organizationId: string, cursor: string | undefined, limit: number) {
    await this.authz.require(principal, organizationId, "api_keys:read");

    return this.repo.listApiKeys(organizationId, { cursor, limit });
  }

  /**
   * Creates a customer API key. The raw key is returned exactly once. A
   * creator can only grant scopes they hold themselves, so a key never
   * exceeds the person who made it.
   */
  async createApiKey(
    principal: Principal,
    organizationId: string,
    input: { name: string; scopes: string[]; projectId?: string; expiresInDays?: number },
    meta: RequestMeta = {},
  ) {
    const access = await this.authz.require(principal, organizationId, "api_keys:write");
    const scopes = [...new Set(input.scopes)];
    const unknown = scopes.filter((s) => !this.rules.isApiKeyScope(s));

    if (unknown.length > 0) throw new ValidationError(`Not API-key scopes: ${unknown.join(", ")}`);

    const missing = scopes.filter((s) => !access.grants(s as never));

    if (missing.length > 0) {
      this.metrics.authorizationDenied.inc({ reason: "permission" });

      throw new AuthorizationError(`You cannot grant scopes you don't hold: ${missing.join(", ")}`);
    }

    if (input.projectId) await this.ownedProject(organizationId, input.projectId);

    const generated = generateApiKey();

    const key = await this.repo.createApiKey({
      organizationId,
      projectId: input.projectId ?? null,
      name: input.name,
      keyPrefix: generated.prefix,
      keyHash: generated.hash,
      scopes,
      createdByUserId: principal.kind === PrincipalKind.User ? principal.userId : null,
      expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * MS_PER_DAY) : null,
    });

    this.metrics.apiKeysCreated.inc();

    await this.audit(
      principal,
      organizationId,
      AuditAction.ApiKeyCreated,
      "api_key",
      key.id,
      { name: key.name, keyPrefix: key.keyPrefix, scopes, projectId: key.projectId },
      meta,
    );

    return { apiKey: key, key: generated.key };
  }

  async revokeApiKey(principal: Principal, organizationId: string, keyId: string, meta: RequestMeta = {}) {
    await this.authz.require(principal, organizationId, "api_keys:write");
    const key = await this.repo.getApiKey(keyId);

    if (!key || key.organizationId !== organizationId) throw new NotFoundError("API key not found");

    if (!(await this.repo.revokeApiKey(key.id, new Date()))) throw new ConflictError("The API key is already revoked");

    this.metrics.apiKeysRevoked.inc();

    await this.audit(
      principal,
      organizationId,
      AuditAction.ApiKeyRevoked,
      "api_key",
      key.id,
      { name: key.name, keyPrefix: key.keyPrefix },
      meta,
    );
  }
}
