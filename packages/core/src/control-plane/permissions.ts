import { ConfigurationError } from "../errors";
import { type ValueOf } from "../const-enum";
/**
 * The authorization vocabulary (ADR-019, ADR-027). Every access decision in
 * the control plane is "does this principal hold permission P on organization
 * O". The gateway's own permissions are listed here; an extension declares its
 * own (`ExtensionPermission`) and grants its members theirs through the
 * membership directory. Application code never compares role names.
 */

export const GATEWAY_PERMISSIONS = [
  "organization:read",
  "organization:write",
  "projects:read",
  "projects:write",
  "api_keys:read",
  "api_keys:write",
  "sources:read",
  "sources:write",
  "targets:read",
  "targets:write",
  "events:read",
  "events:write",
  "events:payload",
  "replay:write",
  "audit:read",
] as const;

export type GatewayPermission = (typeof GATEWAY_PERMISSIONS)[number];

/** A gateway permission, or one an extension declares: `<resource>:<action>`. */
export type Permission = GatewayPermission | `${string}:${string}`;

const PERMISSION_PATTERN = /^[a-z][a-z_]*:[a-z][a-z_]*$/;

const READ_RESOURCES: GatewayPermission[] = [
  "organization:read",
  "projects:read",
  "sources:read",
  "targets:read",
  "events:read",
];

/**
 * Scopes a customer API key may carry from the gateway's permissions. They
 * deliberately exclude API keys, audit and decrypted payloads, so a leaked key
 * can never mint more keys or read raw bodies. `events:write` is reserved for
 * an event-publishing API and currently grants nothing.
 */
export const GATEWAY_API_KEY_SCOPES = [
  "events:read",
  "events:write",
  "targets:read",
  "targets:write",
  "sources:read",
  "sources:write",
  "replay:write",
  "organization:read",
  "organization:write",
] as const satisfies readonly GatewayPermission[];

/**
 * Maps a key's scopes to a permission. Listing projects and environments is
 * implied by any read scope, because every scoped listing is filtered by
 * them.
 */
export function scopeGrants(scopes: readonly string[], permission: Permission): boolean {
  if (permission === "projects:read") return scopes.some((s) => s.endsWith(":read"));

  return scopes.includes(permission);
}

/**
 * The platform operator keys configured in the environment (ADMIN_API_KEY,
 * API_KEYS_JSON) keep their original three roles; they map onto the same
 * permission vocabulary. `viewer` reads, `operator` also changes targets and
 * replays, `admin` holds every permission.
 */
export const OperatorRole = { Viewer: "viewer", Operator: "operator", Admin: "admin" } as const;

export type OperatorRole = ValueOf<typeof OperatorRole>;

const OPERATOR_ROLE_PERMISSIONS: Record<Exclude<OperatorRole, "admin">, readonly GatewayPermission[]> = {
  viewer: [...READ_RESOURCES, "api_keys:read"],
  operator: [...READ_RESOURCES, "api_keys:read", "targets:write", "replay:write"],
};

/** Read-only gateway permissions a platform administrator holds on every organization, for support. */
const PLATFORM_SUPPORT_PERMISSIONS: readonly GatewayPermission[] = [...READ_RESOURCES, "api_keys:read", "audit:read"];

/** A permission an extension checks on its own routes, and who else holds it. Its members' roles grant it too. */
export interface ExtensionPermission {
  /** `<resource>:<action>`; must not be a gateway permission. */
  name: `${string}:${string}`;
  /** Operator keys of these roles hold it; an admin key holds every permission. */
  operatorRoles?: readonly Exclude<OperatorRole, "admin">[];
  /** Platform administrators hold it on every organization. Read permissions only. */
  platformSupport?: boolean;
  /** A customer API key may carry it as a scope (only when its creator holds it). */
  apiKeyScope?: boolean;
  /** Still allowed while the organization is suspended (for example, whatever lifts the suspension). */
  allowedWhileSuspended?: boolean;
}

/**
 * The authorization rules of a build: the gateway's permissions plus an
 * extension's. Refuses a declaration that would widen what the gateway itself
 * protects.
 */
export class AccessRules {
  readonly permissions: readonly Permission[];
  readonly apiKeyScopes: readonly string[];
  private readonly operatorGrants: Record<Exclude<OperatorRole, "admin">, ReadonlySet<string>>;
  private readonly supportGrants: ReadonlySet<string>;
  private readonly suspendedExempt: ReadonlySet<string>;
  private readonly all: ReadonlySet<string>;

  constructor(extension: readonly ExtensionPermission[] = []) {
    const names = new Set<string>(GATEWAY_PERMISSIONS);

    for (const p of extension) {
      if (!PERMISSION_PATTERN.test(p.name))
        throw new ConfigurationError(`Extension permission "${p.name}" is not <resource>:<action>`);

      if (names.has(p.name)) throw new ConfigurationError(`Permission "${p.name}" is declared twice`);

      if (p.platformSupport && !p.name.endsWith(":read"))
        throw new ConfigurationError(`Platform support access is read-only; "${p.name}" is not a read permission`);

      names.add(p.name);
    }

    this.all = names;
    this.permissions = [...names] as Permission[];
    this.apiKeyScopes = [...GATEWAY_API_KEY_SCOPES, ...extension.filter((p) => p.apiKeyScope).map((p) => p.name)];

    const operatorRole = (role: Exclude<OperatorRole, "admin">) =>
      new Set<string>([
        ...OPERATOR_ROLE_PERMISSIONS[role],
        ...extension.filter((p) => p.operatorRoles?.includes(role)).map((p) => p.name),
      ]);

    this.operatorGrants = { viewer: operatorRole("viewer"), operator: operatorRole("operator") };

    this.supportGrants = new Set<string>([
      ...PLATFORM_SUPPORT_PERMISSIONS,
      ...extension.filter((p) => p.platformSupport).map((p) => p.name),
    ]);

    this.suspendedExempt = new Set(extension.filter((p) => p.allowedWhileSuspended).map((p) => p.name));
  }

  isPermission(value: unknown): value is Permission {
    return typeof value === "string" && this.all.has(value);
  }

  isApiKeyScope(value: unknown): boolean {
    return typeof value === "string" && this.apiKeyScopes.includes(value);
  }

  operatorRoleGrants(role: OperatorRole, permission: Permission): boolean {
    if (role === OperatorRole.Admin) return this.all.has(permission);

    return this.operatorGrants[role].has(permission);
  }

  platformSupportGrants(permission: Permission): boolean {
    return this.supportGrants.has(permission);
  }

  allowedWhileSuspended(permission: Permission): boolean {
    return this.suspendedExempt.has(permission);
  }
}
