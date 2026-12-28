import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  AccessBlockedError,
  AccessRules,
  AuthorizationError,
  NotFoundError,
  StorageRepository,
  scopeGrants,
  type Permission,
  type Tenant,
  TenantStatus,
  ErrorCode,
  PrincipalKind,
  OperatorRole,
} from "@pulsehook/core";
import type { PulseHookMetrics } from "@pulsehook/observability";
import { ACCESS_RULES, MEMBERSHIP_DIRECTORY, METRICS } from "../../tokens";
import { isPlatformAdmin, type Principal } from "./principal";

/** A member's access to one organization: the edition's role name and what it grants. */
export interface MemberAccess {
  role: string;
  grants(permission: Permission): boolean;
}

/** User principals' access to organizations; provided by an edition that has user accounts (the open build has none). */
export interface MembershipDirectory {
  accessOf(organizationId: string, userId: string): Promise<MemberAccess | null>;
  organizationsOf(userId: string): Promise<string[]>;
}

export interface OrganizationAccess {
  organization: Tenant;
  /** The member's role, when the principal is a member (user). */
  role: string | null;
  /** An admin operator key: holds every permission on the organizations it can see. */
  operatorAdmin: boolean;
  grants(permission: Permission): boolean;
}

/**
 * The one place that decides whether a principal may do something to an
 * organization (ADR-019). Every organization-scoped operation calls
 * `require(principal, organizationId, permission)`; nothing else compares
 * roles.
 *
 * - No access at all (not a member, another organization's key, a deleted
 *   organization) → 404, so identifiers can't be probed.
 * - Access but not this permission → 403.
 * - Suspended organization → mutations → 403 ORGANIZATION_SUSPENDED, except
 *   the permissions an edition declares allowed while suspended; reads keep
 *   working.
 * - Keys bound to a project only see that project's resources (404 otherwise).
 */
@Injectable()
export class AuthorizationService {
  constructor(
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(METRICS) private readonly metrics: PulseHookMetrics,
    @Inject(ACCESS_RULES) private readonly rules: AccessRules,
    @Optional() @Inject(MEMBERSHIP_DIRECTORY) private readonly memberships: MembershipDirectory | null = null,
  ) {}

  /** Access without a permission check; null when the principal can't see the organization at all. */
  async access(principal: Principal, organizationId: string): Promise<OrganizationAccess | null> {
    const organization = await this.storage.getTenant(organizationId);

    if (!organization) return null;

    if (organization.status === TenantStatus.Deleted && !isPlatformAdmin(principal)) return null;

    switch (principal.kind) {
      case PrincipalKind.Operator: {
        if (principal.tenants !== "*" && !principal.tenants.includes(organizationId)) return null;

        const role = principal.role;

        return {
          organization,
          role: null,
          operatorAdmin: role === OperatorRole.Admin,
          grants: (p) => this.rules.operatorRoleGrants(role, p),
        };
      }

      case PrincipalKind.User: {
        const member = (await this.memberships?.accessOf(organizationId, principal.userId)) ?? null;

        if (member) {
          return { organization, role: member.role, operatorAdmin: false, grants: (p) => member.grants(p) };
        }

        if (principal.platformAdmin) {
          return {
            organization,
            role: null,
            operatorAdmin: false,
            grants: (p) => this.rules.platformSupportGrants(p),
          };
        }

        return null;
      }

      case PrincipalKind.ApiKey: {
        if (principal.organizationId !== organizationId) return null;

        const scopes = principal.scopes;

        return { organization, role: null, operatorAdmin: false, grants: (p) => scopeGrants(scopes, p) };
      }
    }
  }

  async require(
    principal: Principal,
    organizationId: string,
    permission: Permission,
    resource: { projectId?: string | null } = {},
  ): Promise<OrganizationAccess> {
    const access = await this.access(principal, organizationId);

    if (!access) {
      this.metrics.authorizationDenied.inc({ reason: "not_member" });

      throw new NotFoundError("Organization not found");
    }

    if (
      principal.kind === PrincipalKind.ApiKey &&
      principal.projectId !== null &&
      resource.projectId !== undefined &&
      resource.projectId !== principal.projectId
    ) {
      this.metrics.authorizationDenied.inc({ reason: "scope" });

      throw new NotFoundError("Not found");
    }

    if (!access.grants(permission)) {
      this.metrics.authorizationDenied.inc({
        reason: principal.kind === PrincipalKind.ApiKey ? "scope" : "permission",
      });

      throw new AuthorizationError(`Requires permission "${permission}"`, { permission });
    }

    const mutation = !permission.endsWith(":read") && permission !== "events:payload";

    if (
      access.organization.status === TenantStatus.Suspended &&
      mutation &&
      !this.rules.allowedWhileSuspended(permission)
    ) {
      throw new AccessBlockedError(ErrorCode.OrganizationSuspended, "The organization is suspended");
    }

    return access;
  }

  async can(principal: Principal, organizationId: string, permission: Permission): Promise<boolean> {
    const access = await this.access(principal, organizationId);

    return access !== null && access.grants(permission);
  }

  /**
   * Which organizations a principal may list: every one ("*") or these ids. A deleted organization is gone for
   * everyone but a platform administrator, as in `access`: deletion is a status, never a cascade (an extension's
   * rows, such as memberships, may still name it), so the filter is applied here, once, for every caller.
   */
  async visibleOrganizationIds(principal: Principal): Promise<"*" | string[]> {
    switch (principal.kind) {
      case PrincipalKind.Operator:
        return principal.tenants === "*" ? "*" : this.withoutDeleted([...principal.tenants]);
      case PrincipalKind.User:
        if (principal.platformAdmin) return "*";

        return this.withoutDeleted((await this.memberships?.organizationsOf(principal.userId)) ?? []);
      case PrincipalKind.ApiKey:
        return this.withoutDeleted([principal.organizationId]);
    }
  }

  /** The ids, in order, of organizations that exist and are not deleted. */
  private async withoutDeleted(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return ids;

    const live = new Set(
      (await this.storage.getTenants(ids)).filter((t) => t.status !== TenantStatus.Deleted).map((t) => t.id),
    );

    return ids.filter((id) => live.has(id));
  }

  requirePlatformAdmin(principal: Principal): void {
    if (!isPlatformAdmin(principal)) {
      this.metrics.authorizationDenied.inc({ reason: "platform" });

      throw new AuthorizationError("Requires platform administration");
    }
  }

  /** The project a principal must stay within (API keys bound to a project), else null. */
  projectRestriction(principal: Principal): string | null {
    return principal.kind === PrincipalKind.ApiKey ? principal.projectId : null;
  }
}
