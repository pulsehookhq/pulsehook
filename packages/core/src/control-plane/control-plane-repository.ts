import type { CursorPage, PaginatedResult } from "../pagination";
import type { Tenant } from "../entities";
import type {
  ApiKey,
  AuditActorType,
  AuditLogRecord,
  CreateAuditLogInput,
  Environment,
  EnvironmentType,
  Project,
} from "./entities";

export interface AuditLogFilter {
  organizationId?: string | null;
  actions?: string[];
  actorType?: AuditActorType;
}

/**
 * The control plane's storage port (ADR-018/ADR-007): organizations,
 * projects and environments, customer API keys and the audit log. Like
 * StorageRepository, it is implemented by the PostgreSQL and the MongoDB
 * adapter and both must pass the same contract suite. It shares the data
 * plane's connection; organizations are the data plane's tenant records. An
 * extension keeps its own records in its own storage and refers to an
 * organization by id (ADR-027).
 *
 * Uniqueness violations (organization slug, project and environment slugs,
 * API-key prefixes) surface as ConflictError.
 */
export abstract class ControlPlaneRepository {
  // --- Organizations (tenant records) ---
  abstract getOrganizationBySlug(slug: string): Promise<Tenant | null>;
  abstract listOrganizationsByIds(ids: readonly string[]): Promise<Tenant[]>;
  abstract countOrganizationsByStatus(): Promise<Record<string, number>>;

  // --- Projects and environments ---
  abstract createProject(input: { organizationId: string; name: string; slug: string }): Promise<Project>;
  abstract getProject(id: string): Promise<Project | null>;
  abstract getProjectBySlug(organizationId: string, slug: string): Promise<Project | null>;
  abstract listProjects(organizationId: string): Promise<Project[]>;
  abstract updateProject(id: string, patch: { name?: string }): Promise<Project>;
  /** Deletes the project and its environments. */
  abstract deleteProject(id: string): Promise<void>;
  abstract countProjects(organizationId: string): Promise<number>;

  abstract createEnvironment(input: {
    organizationId: string;
    projectId: string;
    name: string;
    slug: string;
    type: EnvironmentType;
  }): Promise<Environment>;
  abstract getEnvironment(id: string): Promise<Environment | null>;
  abstract listEnvironments(organizationId: string, projectId?: string): Promise<Environment[]>;
  abstract updateEnvironment(id: string, patch: { name?: string; type?: EnvironmentType }): Promise<Environment>;
  abstract deleteEnvironment(id: string): Promise<void>;
  abstract countEnvironments(organizationId: string): Promise<number>;

  // --- API keys ---
  abstract createApiKey(input: Omit<ApiKey, "id" | "createdAt" | "lastUsedAt" | "revokedAt">): Promise<ApiKey>;
  abstract getApiKey(id: string): Promise<ApiKey | null>;
  abstract getApiKeyByPrefix(prefix: string): Promise<ApiKey | null>;
  abstract listApiKeys(organizationId: string, page: CursorPage): Promise<PaginatedResult<ApiKey>>;
  abstract revokeApiKey(id: string, at: Date): Promise<boolean>;
  abstract touchApiKey(id: string, at: Date): Promise<void>;

  // --- Audit ---
  abstract createAuditLog(input: CreateAuditLogInput): Promise<AuditLogRecord>;
  abstract listAuditLogs(filter: AuditLogFilter, page: CursorPage): Promise<PaginatedResult<AuditLogRecord>>;
}
