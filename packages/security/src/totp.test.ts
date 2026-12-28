import { describe, expect, it } from "vitest";
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  otpauthUrl,
  totpCode,
  totpStep,
  verifyTotp,
} from "./totp";

// RFC 6238 Appendix B, SHA-1 secret "12345678901234567890"; the RFC lists 8 digits, we use the last 6.
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890", "ascii"));

describe("TOTP", () => {
  it.each([
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
  ])("matches the RFC 6238 vector at t=%i", (seconds, expected) => {
    expect(totpCode(RFC_SECRET, seconds * 1000)).toBe(expected);
  });

  it("round-trips base32 and generates 160-bit secrets", () => {
    const bytes = Buffer.from("hello world!");

    expect(base32Decode(base32Encode(bytes)).equals(bytes)).toBe(true);
    const secret = generateTotpSecret();

    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(generateTotpSecret()).not.toBe(secret);
    expect(() => base32Decode("not*base32")).toThrow();
  });

  it("accepts the current step and one step either side, nothing further", () => {
    const now = 1_700_000_000_000;
    const step = totpStep(now);
    const at = (s: number) => totpCode(RFC_SECRET, s * 30_000);

    expect(verifyTotp(RFC_SECRET, at(step), now, null)).toEqual({ ok: true, step });
    expect(verifyTotp(RFC_SECRET, at(step - 1), now, null)).toEqual({ ok: true, step: step - 1 });
    expect(verifyTotp(RFC_SECRET, at(step + 1), now, null)).toEqual({ ok: true, step: step + 1 });
    expect(verifyTotp(RFC_SECRET, at(step - 2), now, null).ok).toBe(false);
    expect(verifyTotp(RFC_SECRET, at(step + 2), now, null).ok).toBe(false);
  });

  it("refuses a step that was already used, and older ones (replay)", () => {
    const now = 1_700_000_000_000;
    const step = totpStep(now);
    const code = totpCode(RFC_SECRET, now);

    expect(verifyTotp(RFC_SECRET, code, now, step).ok).toBe(false);
    expect(verifyTotp(RFC_SECRET, code, now, step + 1).ok).toBe(false);
    expect(verifyTotp(RFC_SECRET, code, now, step - 1).ok).toBe(true);
  });

  it("rejects malformed codes without throwing", () => {
    for (const bad of ["", "12345", "1234567", "abcdef", "12 456"]) {
      expect(verifyTotp(RFC_SECRET, bad, 1_700_000_000_000, null).ok).toBe(false);
    }
  });

  it("builds an otpauth URL authenticator apps can import", () => {
    const url = otpauthUrl({ secret: "ABC234", account: "ada@example.com", issuer: "PulseHook" });

    expect(url).toBe(
      "otpauth://totp/PulseHook:ada%40example.com?secret=ABC234&issuer=PulseHook&algorithm=SHA1&digits=6&period=30",
    );
  });
});

describe("recovery codes", () => {
  it("generates distinct, unambiguous codes that normalize and hash consistently", () => {
    const codes = generateRecoveryCodes();

    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);

    for (const code of codes) {
      expect(code).toMatch(/^[2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5}$/);
      expect(normalizeRecoveryCode(code.toLowerCase().replace("-", " "))).toBe(code);
      expect(hashRecoveryCode(code)).toMatch(/^[0-9a-f]{64}$/);
    }

    expect(normalizeRecoveryCode("short")).toBeNull();
    expect(normalizeRecoveryCode("0O1I0-O1I0O")).toBeNull();
  });
});
