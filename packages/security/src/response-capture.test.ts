import { describe, expect, it } from "vitest";
import { maskSecretsInText, REDACTED, sanitizeResponseHeaders, truncateResponseBody } from "./response-capture";

describe("sanitizeResponseHeaders", () => {
  it("redacts sensitive headers case-insensitively and keeps benign ones", () => {
    const out = sanitizeResponseHeaders({
      "Set-Cookie": ["a=1", "b=2"],
      Authorization: "Bearer x",
      "WWW-Authenticate": "Basic",
      "X-Custom-Token": "abc",
      "X-Webhook-Signature": "sig",
      "Content-Type": "application/json",
      "Retry-After": "30",
    });

    expect(out["set-cookie"]).toBe(REDACTED);
    expect(out["authorization"]).toBe(REDACTED);
    expect(out["www-authenticate"]).toBe(REDACTED);
    expect(out["x-custom-token"]).toBe(REDACTED);
    expect(out["x-webhook-signature"]).toBe(REDACTED);
    expect(out["content-type"]).toBe("application/json");
    expect(out["retry-after"]).toBe("30");
  });

  it("joins array values, skips undefined and caps value length and header count", () => {
    const many: Record<string, string | string[] | undefined> = { "x-multi": ["a", "b"], "x-none": undefined };

    for (let i = 0; i < 100; i++) many[`x-h${i}`] = "v";

    many["x-long"] = "z".repeat(5000);
    const out = sanitizeResponseHeaders(many);

    expect(out["x-multi"]).toBe("a, b");
    expect("x-none" in out).toBe(false);
    expect(Object.keys(out).length).toBe(64);
    const long = sanitizeResponseHeaders({ "x-long": "z".repeat(5000) });

    expect(long["x-long"]).toHaveLength(512);
  });
});

describe("truncateResponseBody", () => {
  it("returns short bodies unchanged", () => {
    expect(truncateResponseBody(Buffer.from("boom"))).toBe("boom");
  });

  it("caps at 4000 characters by default", () => {
    expect(truncateResponseBody(Buffer.from("a".repeat(10_000)))).toHaveLength(4000);
  });

  it("counts characters, not bytes, for multi-byte input", () => {
    const out = truncateResponseBody(Buffer.from("é".repeat(5000)));

    expect(out).toHaveLength(4000);
  });

  it("strips NUL bytes", () => {
    expect(truncateResponseBody(Buffer.from("a\u0000b"))).toBe("ab");
  });

  it("returns an empty string for an empty body", () => {
    expect(truncateResponseBody(Buffer.alloc(0))).toBe("");
  });
});

describe("maskSecretsInText", () => {
  it("masks bearer tokens, JWTs, prefixed secrets and secret-named fields", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl";

    const out = maskSecretsInText(
      `denied: Bearer abcdef123456 jwt=${jwt} key phs_abcdefghijklmnop {"password":"hunter2","api_key":"k1"} token=zzz&ok=1`,
    );

    expect(out).not.toMatch(/abcdef123456|hunter2|zzz|phs_abcdefghijklmnop|eyJhbGci|"k1"/);
    expect(out).toContain("denied:");
    expect(out).toContain("ok=1");
  });

  it("leaves ordinary error text alone", () => {
    const text = '{"error":"upstream timed out","status":502,"detail":"retry later"}';

    expect(maskSecretsInText(text)).toBe(text);
  });
});
