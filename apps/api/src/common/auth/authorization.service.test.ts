import { describe, expect, it } from "vitest";
import { AccessRules, TenantStatus, type StorageRepository, type Tenant } from "@pulsehook/core";
import type { PulseHookMetrics } from "@pulsehook/observability";
import { AuthorizationService, type MembershipDirectory } from "./authorization.service";
import type { Principal } from "./principal";

const tenant = (id: string, status: Tenant["status"]): Tenant =>
  ({ id, name: id, slug: id, status, statusReason: null, createdAt: new Date(), updatedAt: new Date() }) as Tenant;

const TENANTS = [
  tenant("live", TenantStatus.Active),
  tenant("paused", TenantStatus.Suspended),
  tenant("gone", TenantStatus.Deleted),
];

const storage = {
  getTenant: async (id: string) => TENANTS.find((t) => t.id === id) ?? null,
  getTenants: async (ids: string[]) => TENANTS.filter((t) => ids.includes(t.id)),
} as unknown as StorageRepository;

// A membership directory whose rows still name a deleted organization, as an extension's may (no cascade).
const memberships: MembershipDirectory = {
  accessOf: async () => ({ role: "owner", grants: () => true }),
  organizationsOf: async () => ["live", "gone", "paused", "missing"],
};

const authz = new AuthorizationService(storage, {} as PulseHookMetrics, new AccessRules([]), memberships);

const user = (platformAdmin = false): Principal => ({
  kind: "user",
  name: "user:u1",
  userId: "u1",
  email: "u1@example.test",
  platformAdmin,
  emailVerified: true,
});

describe("AuthorizationService: deleted organizations", () => {
  it("leaves a deleted (or unknown) organization out of what a member may list, in the directory's order", async () => {
    expect(await authz.visibleOrganizationIds(user())).toEqual(["live", "paused"]);
  });

  it("does the same for operator keys and API keys", async () => {
    expect(
      await authz.visibleOrganizationIds({ kind: "operator", name: "ops", role: "viewer", tenants: ["gone", "live"] }),
    ).toEqual(["live"]);

    expect(
      await authz.visibleOrganizationIds({
        kind: "api_key",
        name: "key:phk_x",
        keyId: "k1",
        organizationId: "gone",
        projectId: null,
        scopes: [],
      }),
    ).toEqual([]);
  });

  it("still shows a platform administrator everything, and denies members access to the deleted one", async () => {
    expect(await authz.visibleOrganizationIds(user(true))).toBe("*");
    expect(await authz.access(user(), "gone")).toBeNull();
    expect(await authz.access(user(), "live")).not.toBeNull();
  });
});
