import { describe, expect, it } from "vitest";
import { sanitizeAuditMetadata } from "./audit-service";

describe("audit metadata sanitization", () => {
  it("drops secret-bearing keys at any depth and keeps identifiers", () => {
    const out = sanitizeAuditMetadata({
      name: "ci",
      scopes: ["events:read"],
      signingSecret: "whsec_1",
      apiKey: "phk_x",
      nested: { token: "t", password: "p", keyHash: "h", headers: { authorization: "a" }, fields: ["url"] },
      rawBody: "{}",
      targetId: "tgt_1",
    });

    expect(out).toEqual({ name: "ci", scopes: ["events:read"], nested: { fields: ["url"] }, targetId: "tgt_1" });
    expect(JSON.stringify(out)).not.toMatch(/whsec|phk_|"t"|"p"/);
  });

  it("bounds strings, arrays and depth", () => {
    const out = sanitizeAuditMetadata({
      long: "x".repeat(2_000),
      many: Array.from({ length: 100 }, (_, i) => i),
      deep: { a: { b: { c: { d: 1 } } } },
      when: new Date("2026-09-21T00:00:00Z"),
    })!;

    expect((out.long as string).length).toBe(501);
    expect(out.many).toHaveLength(50);
    expect(out.deep).toEqual({ a: { b: "[truncated]" } });
    expect(out.when).toBe("2026-09-21T00:00:00.000Z");
    expect(sanitizeAuditMetadata(null)).toBeNull();
  });
});
