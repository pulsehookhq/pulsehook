import { describe, expect, it } from "vitest";
import { AccessRules, GATEWAY_API_KEY_SCOPES, scopeGrants } from "./permissions";
import { isValidSlug, slugify } from "./slug";

describe("authorization rules", () => {
  const rules = new AccessRules([
    { name: "reports:read", operatorRoles: ["viewer", "operator"], platformSupport: true, apiKeyScope: true },
    { name: "reports:write", apiKeyScope: true, allowedWhileSuspended: true },
    { name: "team:write" },
  ]);

  it("API-key scopes never include key, audit or payload permissions", () => {
    for (const s of ["api_keys:read", "api_keys:write", "audit:read", "events:payload"]) {
      expect((GATEWAY_API_KEY_SCOPES as readonly string[]).includes(s)).toBe(false);
      expect(rules.isApiKeyScope(s)).toBe(false);
    }

    expect(rules.isApiKeyScope("reports:write")).toBe(true);
    expect(rules.isApiKeyScope("team:write")).toBe(false);
    expect(scopeGrants(["events:read"], "events:read")).toBe(true);
    expect(scopeGrants(["events:read"], "targets:write")).toBe(false);
    expect(scopeGrants(["events:read"], "projects:read")).toBe(true);
  });

  it("maps the operator roles onto the gateway's and the declared permissions", () => {
    expect(rules.operatorRoleGrants("viewer", "events:read")).toBe(true);
    expect(rules.operatorRoleGrants("viewer", "reports:read")).toBe(true);
    expect(rules.operatorRoleGrants("viewer", "targets:write")).toBe(false);
    expect(rules.operatorRoleGrants("viewer", "audit:read")).toBe(false);
    expect(rules.operatorRoleGrants("operator", "replay:write")).toBe(true);
    expect(rules.operatorRoleGrants("operator", "events:payload")).toBe(false);
    expect(rules.operatorRoleGrants("operator", "team:write")).toBe(false);
    expect(rules.operatorRoleGrants("admin", "events:payload")).toBe(true);
    expect(rules.operatorRoleGrants("admin", "team:write")).toBe(true);
    expect(rules.operatorRoleGrants("admin", "unknown:write")).toBe(false);
  });

  it("gives platform support read access only, and exempts only declared permissions from a suspension", () => {
    expect(rules.platformSupportGrants("audit:read")).toBe(true);
    expect(rules.platformSupportGrants("reports:read")).toBe(true);
    expect(rules.platformSupportGrants("targets:write")).toBe(false);
    expect(rules.allowedWhileSuspended("reports:write")).toBe(true);
    expect(rules.allowedWhileSuspended("targets:write")).toBe(false);
  });

  it("refuses declarations that would widen the gateway's own rules", () => {
    expect(() => new AccessRules([{ name: "targets:write" }])).toThrow(/declared twice/);
    expect(() => new AccessRules([{ name: "reports:write", platformSupport: true }])).toThrow(/read-only/);
    expect(() => new AccessRules([{ name: "Reports:read" } as never])).toThrow(/resource/);
    expect(() => new AccessRules([{ name: "reports:read" }, { name: "reports:read" }])).toThrow(/declared twice/);
  });

  it("the open build has the gateway's permissions only", () => {
    const open = new AccessRules();

    expect(open.isPermission("targets:write")).toBe(true);
    expect(open.isPermission("reports:read")).toBe(false);
    expect(open.apiKeyScopes).toEqual(GATEWAY_API_KEY_SCOPES);
  });
});

describe("slugs", () => {
  it("derives valid slugs from names", () => {
    expect(slugify("Acme, Inc.")).toBe("acme-inc");
    expect(slugify("Ünïcödé Café")).toBe("unicode-cafe");
    expect(slugify("!!!")).toBe("org");
    expect(isValidSlug("acme-inc")).toBe(true);
    expect(isValidSlug("-acme")).toBe(false);
    expect(isValidSlug("Acme")).toBe(false);
    expect(isValidSlug("a--b")).toBe(false);
  });
});
