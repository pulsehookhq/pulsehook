import { createHash, timingSafeEqual } from "node:crypto";
import type { AppConfig } from "@pulsehook/config";
import { OperatorRole, PrincipalKind, AuditActorType, type AuditActor } from "@pulsehook/core";

/**
 * Who is calling (ADR-019). Three kinds, all resolved from the bearer token:
 * - operator: PulseHook's own keys from the environment (ADMIN_API_KEY,
 *   API_KEYS_JSON), with the original viewer/operator/admin roles;
 * - user: a person with a session, authorized per organization by membership;
 * - api_key: a customer key bound to one organization (and optionally one
 *   project), authorized by its scopes.
 * `name` is a log-safe identifier (never an email or a key).
 */
export interface OperatorPrincipal {
  kind: typeof PrincipalKind.Operator;
  name: string;
  role: OperatorRole;
  tenants: "*" | readonly string[];
}

export interface UserPrincipal {
  kind: typeof PrincipalKind.User;
  name: string;
  userId: string;
  email: string;
  platformAdmin: boolean;
  /** False until the address is verified; gates API-key creation and event dispatch (@RequireVerifiedEmail). */
  emailVerified: boolean;
}

export interface ApiKeyPrincipal {
  kind: typeof PrincipalKind.ApiKey;
  name: string;
  keyId: string;
  organizationId: string;
  projectId: string | null;
  scopes: readonly string[];
}

export type Principal = OperatorPrincipal | UserPrincipal | ApiKeyPrincipal;

/** Platform administration is a separate boundary from any organization role (ADR-019). */
export function isPlatformAdmin(p: Principal): boolean {
  return (
    (p.kind === PrincipalKind.Operator && p.role === OperatorRole.Admin && p.tenants === "*") ||
    (p.kind === PrincipalKind.User && p.platformAdmin)
  );
}

/** PulseHook staff: operator keys of any role, and platform-admin users. */
export function isStaff(p: Principal): boolean {
  return p.kind === PrincipalKind.Operator || (p.kind === PrincipalKind.User && p.platformAdmin);
}

export function auditActor(p: Principal): AuditActor {
  switch (p.kind) {
    case PrincipalKind.Operator:
      return { type: AuditActorType.Operator, id: p.name, label: p.name };
    case PrincipalKind.User:
      return { type: AuditActorType.User, id: p.userId, label: p.email };
    case PrincipalKind.ApiKey:
      return { type: AuditActorType.ApiKey, id: p.keyId, label: p.name };
  }
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Resolves a presented bearer key to an operator principal. Every
 * comparison is constant-time over fixed-length SHA-256 digests, so neither
 * the key's content nor its length leaks through response timing. All
 * candidates are compared (no early exit) for the same reason.
 */
export class ApiKeyResolver {
  private readonly rootDigest: Buffer;
  private readonly scoped: Array<{ digest: Buffer; principal: OperatorPrincipal }>;

  constructor(auth: AppConfig["auth"]) {
    this.rootDigest = sha256(auth.adminApiKey);

    this.scoped = auth.scopedKeys.map((k) => ({
      digest: Buffer.from(k.keySha256, "hex"),
      principal: { kind: PrincipalKind.Operator, name: k.name, role: k.role, tenants: k.tenants },
    }));
  }

  resolve(presentedKey: string): OperatorPrincipal | null {
    const digest = sha256(presentedKey);
    let match: OperatorPrincipal | null = null;

    if (timingSafeEqual(digest, this.rootDigest)) {
      match = { kind: PrincipalKind.Operator, name: "root-admin", role: OperatorRole.Admin, tenants: "*" };
    }

    for (const candidate of this.scoped) {
      if (timingSafeEqual(digest, candidate.digest) && match === null) {
        match = candidate.principal;
      }
    }

    return match;
  }
}

export function extractBearer(header: string | undefined): string | null {
  if (!header) return null;

  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());

  return match?.[1] ?? null;
}
