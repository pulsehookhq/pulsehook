import { describe, expect, it } from "vitest";
import {
  apiKeyMatches,
  dummyPasswordHash,
  generateApiKey,
  generateOneTimeToken,
  hashApiKey,
  hashOneTimeToken,
  hashPassword,
  parseApiKeyPrefix,
  verifyPassword,
} from "./credentials";

describe("password hashing", () => {
  it("verifies the right password only, with a fresh salt per hash", async () => {
    const a = await hashPassword("correct horse battery staple");
    const b = await hashPassword("correct horse battery staple");

    expect(a).not.toBe(b);
    expect(a.startsWith("scrypt$16384$8$1$")).toBe(true);
    expect(a).not.toContain("correct horse");
    expect(await verifyPassword("correct horse battery staple", a)).toBe(true);
    expect(await verifyPassword("correct horse battery stapl", a)).toBe(false);
  });

  it("returns false (never throws) for malformed stored hashes", async () => {
    for (const bad of ["", "plain", "scrypt$1$2$3$x$y", "scrypt$99999999$8$1$AAAAAAAAAAAAAAAA$AAAA", "bcrypt$..."]) {
      expect(await verifyPassword("x", bad)).toBe(false);
    }

    expect(await verifyPassword("x", await dummyPasswordHash())).toBe(false);
  });
});

describe("API keys", () => {
  it("generates phk_ keys whose prefix parses back and whose hash is all that needs storing", () => {
    const k = generateApiKey();

    expect(k.key).toMatch(/^phk_[A-Za-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
    expect(parseApiKeyPrefix(k.key)).toBe(k.prefix);
    expect(k.hash).toBe(hashApiKey(k.key));
    expect(k.hash).not.toContain(k.key);
    expect(apiKeyMatches(k.key, k.hash)).toBe(true);
    expect(apiKeyMatches(`${k.key}x`, k.hash)).toBe(false);
    expect(apiKeyMatches(k.key, "zz")).toBe(false);
  });

  it("rejects strings that are not PulseHook keys", () => {
    for (const bad of ["", "phk_", "phs_abc", "phk_short_x", `phk_${"a".repeat(12)}_${"b".repeat(42)}`]) {
      expect(parseApiKeyPrefix(bad)).toBeNull();
    }

    expect(new Set(Array.from({ length: 50 }, () => generateApiKey().prefix)).size).toBe(50);
  });

  it("one-time tokens hash deterministically", () => {
    const t = generateOneTimeToken();

    expect(hashOneTimeToken(t.token)).toBe(t.hash);
  });
});
