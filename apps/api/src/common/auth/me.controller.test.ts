import { describe, expect, it } from "vitest";
import type { AuthorizationService } from "./authorization.service";
import { MeController } from "./me.controller";
import type { Principal } from "./principal";

const authz = {
  visibleOrganizationIds: async (p: Principal) => (p.kind === "operator" ? p.tenants : []),
} as unknown as AuthorizationService;

describe("GET /me", () => {
  it("describes an operator with its role and the organizations it can open", async () => {
    const me = await new MeController(authz).me({ kind: "operator", name: "ops", role: "viewer", tenants: ["acme"] });

    expect(me).toEqual({ kind: "operator", name: "ops", role: "viewer", organizations: ["acme"] });
  });

  it("describes an API key by its organization, project and scopes", async () => {
    const me = await new MeController(authz).me({
      kind: "api_key",
      name: "key:phk_ab12",
      keyId: "k1",
      organizationId: "org_1",
      projectId: null,
      scopes: ["events:read"],
    });

    expect(me).toEqual({ kind: "api_key", organizationId: "org_1", projectId: null, scopes: ["events:read"] });
  });

  it("lets an edition describe the principals it adds", async () => {
    const profile = { describe: async (p: Principal) => (p.kind === "user" ? { kind: "user", custom: true } : null) };

    const controller = new MeController(authz, profile);

    const user = await controller.me({
      kind: "user",
      name: "user:u1",
      userId: "u1",
      email: "a@example.com",
      platformAdmin: false,
      emailVerified: true,
    });

    expect(user).toEqual({ kind: "user", custom: true });

    expect(await controller.me({ kind: "operator", name: "root-admin", role: "admin", tenants: "*" })).toMatchObject({
      kind: "operator",
      organizations: "*",
    });
  });
});
