import {
  ConflictError,
  ControlPlaneRepository,
  NotFoundError,
  normalizePageLimit,
  type ApiKey,
  type AuditLogFilter,
  type AuditLogRecord,
  type CreateAuditLogInput,
  type CursorPage,
  type Environment,
  type EnvironmentType,
  type PaginatedResult,
  type Project,
  type Tenant,
  type TenantStatus,
} from "@pulsehook/core";
import {
  Prisma,
  type PrismaClient,
  type ApiKey as PgApiKey,
  type AuditLog as PgAuditLog,
  type Environment as PgEnvironment,
  type Project as PgProject,
  type Tenant as PgTenant,
} from "../../generated/postgres-client";
import { decodeCursor } from "../cursor";
import { toPage } from "./postgres-storage-repository";

function isUnique(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

async function orConflict<T>(op: Promise<T>, what: string): Promise<T> {
  try {
    return await op;
  } catch (err) {
    if (isUnique(err)) throw new ConflictError(`${what} already exists`);

    throw err;
  }
}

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

function mapProject(row: PgProject): Project {
  return {
    id: row.id,
    organizationId: row.organizationId,
    name: row.name,
    slug: row.slug,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapEnvironment(row: PgEnvironment): Environment {
  return {
    id: row.id,
    organizationId: row.organizationId,
    projectId: row.projectId,
    name: row.name,
    slug: row.slug,
    type: row.type,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapApiKey(row: PgApiKey): ApiKey {
  return {
    id: row.id,
    organizationId: row.organizationId,
    projectId: row.projectId,
    name: row.name,
    keyPrefix: row.keyPrefix,
    keyHash: row.keyHash,
    scopes: [...row.scopes],
    createdByUserId: row.createdByUserId,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
  };
}

function mapAudit(row: PgAuditLog): AuditLogRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    actorType: row.actorType,
    actorId: row.actorId,
    actorLabel: row.actorLabel,
    action: row.action,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    ipAddress: row.ipAddress,
    requestId: row.requestId,
    metadata: (row.metadata as Record<string, unknown> | null) ?? null,
    createdAt: row.createdAt,
  };
}

function cursorArgs(page: CursorPage): { cursor?: { id: string }; skip?: number } {
  return page.cursor ? { cursor: { id: decodeCursor(page.cursor) }, skip: 1 } : {};
}

const NEWEST_FIRST: Array<{ createdAt: "desc" } | { id: "desc" }> = [{ createdAt: "desc" }, { id: "desc" }];

/**
 * PostgreSQL implementation of the control-plane port. Shares the data
 * plane's PrismaClient (one pool per process); Prisma types stay inside this
 * package.
 */
export class PostgresControlPlaneRepository extends ControlPlaneRepository {
  constructor(private readonly prisma: PrismaClient) {
    super();
  }

  // --- Organizations ---

  async getOrganizationBySlug(slug: string): Promise<Tenant | null> {
    const row = await this.prisma.tenant.findUnique({ where: { slug } });

    return row ? mapTenant(row) : null;
  }

  async listOrganizationsByIds(ids: readonly string[]): Promise<Tenant[]> {
    if (ids.length === 0) return [];

    const rows = await this.prisma.tenant.findMany({ where: { id: { in: [...ids] } }, orderBy: NEWEST_FIRST });

    return rows.map(mapTenant);
  }

  async countOrganizationsByStatus(): Promise<Record<string, number>> {
    const groups = await this.prisma.tenant.groupBy({ by: ["status"], _count: { _all: true } });

    return Object.fromEntries(groups.map((g) => [g.status, g._count._all]));
  }

  // --- Projects and environments ---

  async createProject(input: { organizationId: string; name: string; slug: string }): Promise<Project> {
    return mapProject(await orConflict(this.prisma.project.create({ data: input }), "A project with this slug"));
  }

  async getProject(id: string): Promise<Project | null> {
    const row = await this.prisma.project.findUnique({ where: { id } });

    return row ? mapProject(row) : null;
  }

  async getProjectBySlug(organizationId: string, slug: string): Promise<Project | null> {
    const row = await this.prisma.project.findUnique({ where: { organizationId_slug: { organizationId, slug } } });

    return row ? mapProject(row) : null;
  }

  async listProjects(organizationId: string): Promise<Project[]> {
    const rows = await this.prisma.project.findMany({ where: { organizationId }, orderBy: [{ createdAt: "asc" }] });

    return rows.map(mapProject);
  }

  async updateProject(id: string, patch: { name?: string }): Promise<Project> {
    return mapProject(await orNotFound(this.prisma.project.update({ where: { id }, data: patch }), `Project ${id}`));
  }

  async deleteProject(id: string): Promise<void> {
    await orNotFound(this.prisma.project.delete({ where: { id } }), `Project ${id}`);
  }

  async countProjects(organizationId: string): Promise<number> {
    return this.prisma.project.count({ where: { organizationId } });
  }

  async createEnvironment(input: {
    organizationId: string;
    projectId: string;
    name: string;
    slug: string;
    type: EnvironmentType;
  }): Promise<Environment> {
    return mapEnvironment(
      await orConflict(this.prisma.environment.create({ data: input }), "An environment with this slug"),
    );
  }

  async getEnvironment(id: string): Promise<Environment | null> {
    const row = await this.prisma.environment.findUnique({ where: { id } });

    return row ? mapEnvironment(row) : null;
  }

  async listEnvironments(organizationId: string, projectId?: string): Promise<Environment[]> {
    const rows = await this.prisma.environment.findMany({
      where: { organizationId, ...(projectId ? { projectId } : {}) },
      orderBy: [{ createdAt: "asc" }],
    });

    return rows.map(mapEnvironment);
  }

  async updateEnvironment(id: string, patch: { name?: string; type?: EnvironmentType }): Promise<Environment> {
    return mapEnvironment(
      await orNotFound(this.prisma.environment.update({ where: { id }, data: patch }), `Environment ${id}`),
    );
  }

  async deleteEnvironment(id: string): Promise<void> {
    await orNotFound(this.prisma.environment.delete({ where: { id } }), `Environment ${id}`);
  }

  async countEnvironments(organizationId: string): Promise<number> {
    return this.prisma.environment.count({ where: { organizationId } });
  }

  // --- API keys ---

  async createApiKey(input: Omit<ApiKey, "id" | "createdAt" | "lastUsedAt" | "revokedAt">): Promise<ApiKey> {
    return mapApiKey(await orConflict(this.prisma.apiKey.create({ data: input }), "API key prefix"));
  }

  async getApiKey(id: string): Promise<ApiKey | null> {
    const row = await this.prisma.apiKey.findUnique({ where: { id } });

    return row ? mapApiKey(row) : null;
  }

  async getApiKeyByPrefix(prefix: string): Promise<ApiKey | null> {
    const row = await this.prisma.apiKey.findUnique({ where: { keyPrefix: prefix } });

    return row ? mapApiKey(row) : null;
  }

  async listApiKeys(organizationId: string, page: CursorPage): Promise<PaginatedResult<ApiKey>> {
    const limit = normalizePageLimit(page.limit);

    const rows = await this.prisma.apiKey.findMany({
      where: { organizationId },
      orderBy: NEWEST_FIRST,
      take: limit + 1,
      ...cursorArgs(page),
    });

    return toPage(rows, limit, mapApiKey);
  }

  async revokeApiKey(id: string, at: Date): Promise<boolean> {
    const res = await this.prisma.apiKey.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: at } });

    return res.count === 1;
  }

  async touchApiKey(id: string, at: Date): Promise<void> {
    await this.prisma.apiKey.updateMany({ where: { id }, data: { lastUsedAt: at } });
  }

  // --- Audit ---

  async createAuditLog(input: CreateAuditLogInput): Promise<AuditLogRecord> {
    return mapAudit(
      await this.prisma.auditLog.create({
        data: { ...input, metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined },
      }),
    );
  }

  async listAuditLogs(filter: AuditLogFilter, page: CursorPage): Promise<PaginatedResult<AuditLogRecord>> {
    const limit = normalizePageLimit(page.limit);

    const rows = await this.prisma.auditLog.findMany({
      where: {
        ...(filter.organizationId !== undefined ? { organizationId: filter.organizationId } : {}),
        ...(filter.actions ? { action: { in: filter.actions } } : {}),
        ...(filter.actorType ? { actorType: filter.actorType } : {}),
      },
      orderBy: NEWEST_FIRST,
      take: limit + 1,
      ...cursorArgs(page),
    });

    return toPage(rows, limit, mapAudit);
  }
}
