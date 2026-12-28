import { describe, expect, it } from "vitest";
import { validateCustomHeaders, validateDestinationUrl } from "./target-validation";

describe("validateDestinationUrl", () => {
  it("accepts https and strips fragments", () => {
    expect(validateDestinationUrl("https://hooks.example.com/in?x=1#frag", false)).toBe(
      "https://hooks.example.com/in?x=1",
    );
  });

  it("rejects http unless explicitly allowed", () => {
    expect(() => validateDestinationUrl("http://example.com", false)).toThrow(/https/);
    expect(validateDestinationUrl("http://example.com/", true)).toBe("http://example.com/");
  });

  it("rejects non-HTTP schemes, embedded credentials and garbage", () => {
    for (const bad of [
      "ftp://example.com",
      "file:///etc/passwd",
      "gopher://x",
      "https://user:pw@example.com",
      "not a url",
      "javascript:alert(1)",
    ]) {
      expect(() => validateDestinationUrl(bad, true)).toThrow();
    }
  });
});

describe("validateCustomHeaders", () => {
  it("lowercases and accepts ordinary headers", () => {
    expect(validateCustomHeaders({ Authorization: "Bearer t", "X-Team": "payments" })).toEqual({
      authorization: "Bearer t",
      "x-team": "payments",
    });
  });

  it("rejects CR/LF header injection", () => {
    expect(() => validateCustomHeaders({ "x-a": "ok\r\nx-injected: 1" })).toThrow(/control characters/);
  });

  it("rejects reserved hop-by-hop, framing and PulseHook headers", () => {
    for (const name of ["Host", "Content-Length", "Transfer-Encoding", "Connection", "X-PulseHook-Event-Id"]) {
      expect(() => validateCustomHeaders({ [name]: "x" })).toThrow(/reserved/);
    }
  });

  it("rejects invalid names, non-string values and too many headers", () => {
    expect(() => validateCustomHeaders({ "bad name": "x" })).toThrow();
    expect(() => validateCustomHeaders({ "x-a": 1 as unknown as string })).toThrow();

    expect(() =>
      validateCustomHeaders(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`x-${i}`, "v"]))),
    ).toThrow(/At most/);
  });
});
