import type { ClientSession, Connection } from "mongoose";
import {
  ConflictError,
  ControlPlaneRepository,
  NotFoundError,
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
} from "@pulsehook/core";
import type { ApiKeyDoc, AuditLogDoc, EnvironmentDoc, MongoModels, ProjectDoc, TenantDoc } from "./schemas";
import { mapTenant } from "./mongo-storage-repository";
import { isDuplicateKey, seekPage } from "./seek-page";

function mapProject(d: ProjectDoc): Project {
  return {
    id: d._id,
    organizationId: d.organizationId,
    name: d.name,
    slug: d.slug,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

function mapEnvironment(d: EnvironmentDoc): Environment {
  return {
    id: d._id,
    organizationId: d.organizationId,
    projectId: d.projectId,
    name: d.name,
    slug: d.slug,
    type: d.type,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

function mapApiKey(d: ApiKeyDoc): ApiKey {
  return {
    id: d._id,
    organizationId: d.organizationId,
    projectId: d.projectId ?? null,
    name: d.name,
    keyPrefix: d.keyPrefix,
    keyHash: d.keyHash,
    scopes: [...(d.scopes ?? [])],
    createdByUserId: d.createdByUserId ?? null,
    lastUsedAt: d.lastUsedAt ?? null,
    expiresAt: d.expiresAt ?? null,
    revokedAt: d.revokedAt ?? null,
    createdAt: d.createdAt,
  };
}

function mapAudit(d: AuditLogDoc): AuditLogRecord {
  return {
    id: d._id,
    organizationId: d.organizationId ?? null,
    actorType: d.actorType,
    actorId: d.actorId ?? null,
    actorLabel: d.actorLabel,
    action: d.action,
    resourceType: d.resourceType,
    resourceId: d.resourceId ?? null,
    ipAddress: d.ipAddress ?? null,
    requestId: d.requestId ?? null,
    metadata: d.metadata ?? null,
    createdAt: d.createdAt,
  };
}

async function orConflict<T>(op: Promise<T>, what: string): Promise<T> {
  try {
    return await op;
  } catch (err) {
    if (isDuplicateKey(err)) throw new ConflictError(`${what} already exists`);

    throw err;
  }
}

/**
 * MongoDB implementation of the control-plane port. Shares the data plane's
 * connection and models. Where PostgreSQL relies on row locks, this adapter
 * relies on multi-document transactions: two transactions that write the
 * same document conflict, and `withTransaction` retries the loser.
 */
export class MongoControlPlaneRepository extends ControlPlaneRepository {
  constructor(
    private readonly conn: Connection,
    private readonly models: MongoModels,
  ) {
    super();
  }

  private async inTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = await this.conn.startSession();

    try {
      let result: T | undefined;

      await session.withTransaction(async () => {
        result = await fn(session);
      });

      return result as T;
    } finally {
      await session.endSession();
    }
  }

  // --- Organizations ---

  async getOrganizationBySlug(slug: string): Promise<Tenant | null> {
    const doc = await this.models.tenants.findOne({ slug }).lean<TenantDoc>().exec();

    return doc ? mapTenant(doc) : null;
  }

  async listOrganizationsByIds(ids: readonly string[]): Promise<Tenant[]> {
    if (ids.length === 0) return [];

    const docs = await this.models.tenants
      .find({ _id: { $in: [...ids] } })
      .sort({ createdAt: -1, _id: -1 })
      .lean<TenantDoc[]>()
      .exec();

    return docs.map(mapTenant);
  }

  async countOrganizationsByStatus(): Promise<Record<string, number>> {
    const groups = await this.models.tenants
      .aggregate<{ _id: string; n: number }>([{ $group: { _id: "$status", n: { $sum: 1 } } }])
      .exec();

    return Object.fromEntries(groups.map((g) => [g._id, g.n]));
  }

  // --- Projects and environments ---

  async createProject(input: { organizationId: string; name: string; slug: string }): Promise<Project> {
    const doc = await orConflict(this.models.projects.create(input), "A project with this slug");

    return mapProject(doc.toObject() as ProjectDoc);
  }

  async getProject(id: string): Promise<Project | null> {
    const doc = await this.models.projects.findById(id).lean<ProjectDoc>().exec();

    return doc ? mapProject(doc) : null;
  }

  async getProjectBySlug(organizationId: string, slug: string): Promise<Project | null> {
    const doc = await this.models.projects.findOne({ organizationId, slug }).lean<ProjectDoc>().exec();

    return doc ? mapProject(doc) : null;
  }

  async listProjects(organizationId: string): Promise<Project[]> {
    const docs = await this.models.projects.find({ organizationId }).sort({ createdAt: 1 }).lean<ProjectDoc[]>().exec();

    return docs.map(mapProject);
  }

  async updateProject(id: string, patch: { name?: string }): Promise<Project> {
    const doc = await this.models.projects
      .findOneAndUpdate({ _id: id }, { $set: patch }, { returnDocument: "after" })
      .lean<ProjectDoc>()
      .exec();

    if (!doc) throw new NotFoundError(`Project ${id} not found`);

    return mapProject(doc);
  }

  async deleteProject(id: string): Promise<void> {
    await this.inTransaction(async (session) => {
      const res = await this.models.projects.deleteOne({ _id: id }, { session }).exec();

      if (res.deletedCount === 0) throw new NotFoundError(`Project ${id} not found`);

      await this.models.environments.deleteMany({ projectId: id }, { session }).exec();
    });
  }

  async countProjects(organizationId: string): Promise<number> {
    return this.models.projects.countDocuments({ organizationId }).exec();
  }

  async createEnvironment(input: {
    organizationId: string;
    projectId: string;
    name: string;
    slug: string;
    type: EnvironmentType;
  }): Promise<Environment> {
    const doc = await orConflict(this.models.environments.create(input), "An environment with this slug");

    return mapEnvironment(doc.toObject() as EnvironmentDoc);
  }

  async getEnvironment(id: string): Promise<Environment | null> {
    const doc = await this.models.environments.findById(id).lean<EnvironmentDoc>().exec();

    return doc ? mapEnvironment(doc) : null;
  }

  async listEnvironments(organizationId: string, projectId?: string): Promise<Environment[]> {
    const docs = await this.models.environments
      .find({ organizationId, ...(projectId ? { projectId } : {}) })
      .sort({ createdAt: 1 })
      .lean<EnvironmentDoc[]>()
      .exec();

    return docs.map(mapEnvironment);
  }

  async updateEnvironment(id: string, patch: { name?: string; type?: EnvironmentType }): Promise<Environment> {
    const doc = await this.models.environments
      .findOneAndUpdate({ _id: id }, { $set: patch }, { returnDocument: "after", runValidators: true })
      .lean<EnvironmentDoc>()
      .exec();

    if (!doc) throw new NotFoundError(`Environment ${id} not found`);

    return mapEnvironment(doc);
  }

  async deleteEnvironment(id: string): Promise<void> {
    const res = await this.models.environments.deleteOne({ _id: id }).exec();

    if (res.deletedCount === 0) throw new NotFoundError(`Environment ${id} not found`);
  }

  async countEnvironments(organizationId: string): Promise<number> {
    return this.models.environments.countDocuments({ organizationId }).exec();
  }

  // --- API keys ---

  async createApiKey(input: Omit<ApiKey, "id" | "createdAt" | "lastUsedAt" | "revokedAt">): Promise<ApiKey> {
    const doc = await orConflict(this.models.apiKeys.create(input), "API key prefix");

    return mapApiKey(doc.toObject() as ApiKeyDoc);
  }

  async getApiKey(id: string): Promise<ApiKey | null> {
    const doc = await this.models.apiKeys.findById(id).lean<ApiKeyDoc>().exec();

    return doc ? mapApiKey(doc) : null;
  }

  async getApiKeyByPrefix(prefix: string): Promise<ApiKey | null> {
    const doc = await this.models.apiKeys.findOne({ keyPrefix: prefix }).lean<ApiKeyDoc>().exec();

    return doc ? mapApiKey(doc) : null;
  }

  async listApiKeys(organizationId: string, page: CursorPage): Promise<PaginatedResult<ApiKey>> {
    return seekPage(this.models.apiKeys, { organizationId }, page, mapApiKey);
  }

  async revokeApiKey(id: string, at: Date): Promise<boolean> {
    const res = await this.models.apiKeys.updateOne({ _id: id, revokedAt: null }, { $set: { revokedAt: at } }).exec();

    return res.modifiedCount === 1;
  }

  async touchApiKey(id: string, at: Date): Promise<void> {
    await this.models.apiKeys.updateOne({ _id: id }, { $set: { lastUsedAt: at } }).exec();
  }

  // --- Audit ---

  async createAuditLog(input: CreateAuditLogInput): Promise<AuditLogRecord> {
    const doc = await this.models.auditLogs.create(input);

    return mapAudit(doc.toObject() as AuditLogDoc);
  }

  async listAuditLogs(filter: AuditLogFilter, page: CursorPage): Promise<PaginatedResult<AuditLogRecord>> {
    return seekPage(
      this.models.auditLogs,
      {
        ...(filter.organizationId !== undefined ? { organizationId: filter.organizationId } : {}),
        ...(filter.actions ? { action: { $in: filter.actions } } : {}),
        ...(filter.actorType ? { actorType: filter.actorType } : {}),
      },
      page,
      mapAudit,
    );
  }
}
