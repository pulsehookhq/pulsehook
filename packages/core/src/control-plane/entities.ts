/**
 * Control-plane domain entities (ADR-018): what the open build manages next
 * to the organization itself. Persistence-neutral like the data-plane
 * entities: storage adapters map their records to these shapes. An
 * extension keeps its own records in its own storage (ADR-027).
 *
 * The organization itself is the data plane's `Tenant` (see ../entities.ts);
 * everything here hangs off its id.
 */
import { type ValueOf, valuesOf } from "../const-enum";

export interface Project {
  id: string;
  organizationId: string;
  name: string;
  /** Unique within the organization. */
  slug: string;
  createdAt: Date;
  updatedAt: Date;
}

export const EnvironmentType = { Production: "production", Staging: "staging", Development: "development" } as const;

export type EnvironmentType = ValueOf<typeof EnvironmentType>;

export const ENVIRONMENT_TYPES: readonly EnvironmentType[] = valuesOf(EnvironmentType);

export interface Environment {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  /** Unique within the project. */
  slug: string;
  type: EnvironmentType;
  createdAt: Date;
  updatedAt: Date;
}

export interface ApiKey {
  id: string;
  organizationId: string;
  /** When set, the key only reaches resources of this project. */
  projectId: string | null;
  name: string;
  /** Public, non-secret lookup handle embedded in the key (`phk_<prefix>_<secret>`). */
  keyPrefix: string;
  /** SHA-256 (hex) of the whole key. Keys are 256-bit random, so a fast hash is appropriate. */
  keyHash: string;
  scopes: string[];
  createdByUserId: string | null;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

/** What the API reports for a customer API key: derived from `revokedAt` / `expiresAt`, not stored. */
export const ApiKeyStatus = { Active: "active", Revoked: "revoked", Expired: "expired" } as const;

export type ApiKeyStatus = ValueOf<typeof ApiKeyStatus>;

export const AuditActorType = {
  User: "user",
  ApiKey: "api_key",
  Operator: "operator",
  System: "system",
  /** A third-party system acting through an extension, such as a provider's webhook. */
  External: "external",
} as const;

export type AuditActorType = ValueOf<typeof AuditActorType>;

/** Who is calling: the authenticated principal kinds, which are also audit actor types. */
export const PrincipalKind = {
  User: AuditActorType.User,
  ApiKey: AuditActorType.ApiKey,
  Operator: AuditActorType.Operator,
} as const;

export type PrincipalKind = ValueOf<typeof PrincipalKind>;

export interface AuditLogRecord {
  id: string;
  /** Null for platform-level actions that belong to no organization. */
  organizationId: string | null;
  actorType: AuditActorType;
  actorId: string | null;
  actorLabel: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  ipAddress: string | null;
  requestId: string | null;
  /** Sanitised: never secrets, tokens, signatures or payloads. */
  metadata: Record<string, unknown> | null;
  createdAt: Date;
}

export type CreateAuditLogInput = Omit<AuditLogRecord, "id" | "createdAt">;
