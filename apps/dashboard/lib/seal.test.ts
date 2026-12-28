import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { seal, unseal } from "./seal";

const key = randomBytes(32);

describe("session sealing", () => {
  it("round-trips a value before expiry", () => {
    expect(unseal(seal("api-key-123", key, Date.now() + 60_000), key)).toBe("api-key-123");
  });

  it("does not expose the plaintext in the token", () => {
    expect(seal("super-secret-api-key", key, Date.now() + 60_000)).not.toContain("super-secret");
  });

  it("rejects expired, tampered, foreign-key and malformed tokens", () => {
    const token = seal("k", key, Date.now() + 60_000);
    expect(unseal(seal("k", key, Date.now() - 1), key)).toBeNull();
    const parts = token.split(".");
    const tampered = [
      parts[0],
      parts[1],
      parts[2]!.slice(0, -2) + (parts[2]!.endsWith("A") ? "BB" : "AA"),
      parts[3],
    ].join(".");
    expect(unseal(tampered, key)).toBeNull();
    expect(unseal(token, randomBytes(32))).toBeNull();
    for (const bad of ["", "v1", "v2.a.b.c", "garbage.x.y.z"]) expect(unseal(bad, key)).toBeNull();
  });
});
