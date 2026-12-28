import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ApiKeyResolver, auditActor, extractBearer, isPlatformAdmin, isStaff, type Principal } from "./principal";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const root = "root-admin-key-0123456789abcdef0123456789";

const resolver = new ApiKeyResolver({
  adminApiKey: root,
  scopedKeys: [
    { name: "acme-viewer", keySha256: sha("acme-viewer-key-0123456789"), role: "viewer", tenants: ["acme"] },
    { name: "ops", keySha256: sha("ops-key-0123456789abcdef"), role: "operator", tenants: "*" },
  ],
  metricsAuthToken: null,
  sseTicketTtlSeconds: 60,
});

describe("ApiKeyResolver (operator keys)", () => {
  it("resolves the root admin key to an all-tenant admin operator", () => {
    expect(resolver.resolve(root)).toEqual({ kind: "operator", name: "root-admin", role: "admin", tenants: "*" });
  });

  it("resolves scoped keys by their SHA-256 digest", () => {
    expect(resolver.resolve("acme-viewer-key-0123456789")).toEqual({
      kind: "operator",
      name: "acme-viewer",
      role: "viewer",
      tenants: ["acme"],
    });

    expect(resolver.resolve("ops-key-0123456789abcdef")?.role).toBe("operator");
  });

  it("returns null for unknown keys", () => {
    expect(resolver.resolve("nope")).toBeNull();
    expect(resolver.resolve("")).toBeNull();
  });
});

describe("principal helpers", () => {
  const rootAdmin: Principal = { kind: "operator", name: "root-admin", role: "admin", tenants: "*" };
  const scopedAdmin: Principal = { kind: "operator", name: "a", role: "admin", tenants: ["t1"] };

  const user: Principal = {
    kind: "user",
    name: "user:u1",
    userId: "u1",
    email: "a@example.com",
    platformAdmin: false,
    emailVerified: true,
  };

  const staffUser: Principal = { ...user, platformAdmin: true };

  const key: Principal = {
    kind: "api_key",
    name: "key:abc",
    keyId: "k1",
    organizationId: "o1",
    projectId: null,
    scopes: [],
  };

  it("separates platform administration from organization roles", () => {
    expect(isPlatformAdmin(rootAdmin)).toBe(true);
    expect(isPlatformAdmin(scopedAdmin)).toBe(false);
    expect(isPlatformAdmin(user)).toBe(false);
    expect(isPlatformAdmin(staffUser)).toBe(true);
    expect(isPlatformAdmin(key)).toBe(false);
    expect(isStaff(scopedAdmin)).toBe(true);
    expect(isStaff(key)).toBe(false);
  });

  it("maps principals to audit actors without leaking keys", () => {
    expect(auditActor(user)).toEqual({ type: "user", id: "u1", label: "a@example.com" });
    expect(auditActor(key)).toEqual({ type: "api_key", id: "k1", label: "key:abc" });
    expect(auditActor(rootAdmin)).toEqual({ type: "operator", id: "root-admin", label: "root-admin" });
  });

  it("extracts bearer tokens", () => {
    expect(extractBearer("Bearer abc")).toBe("abc");
    expect(extractBearer("bearer   abc ")).toBe("abc");
    expect(extractBearer("Basic abc")).toBeNull();
    expect(extractBearer(undefined)).toBeNull();
  });
});
