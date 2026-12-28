import { describe, expect, it } from "vitest";
import { forwardedFor } from "./forwarded";

const headers = (value: string | null) => ({ get: (name: string) => (name === "x-forwarded-for" ? value : null) });

describe("forwardedFor", () => {
  it("passes on an address chain", () => {
    expect(forwardedFor(headers("203.0.113.7"))).toEqual({ "x-forwarded-for": "203.0.113.7" });
    expect(forwardedFor(headers(" 203.0.113.7, 10.0.0.2 "))).toEqual({ "x-forwarded-for": "203.0.113.7, 10.0.0.2" });
    expect(forwardedFor(headers("2001:db8::1, ::ffff:10.0.0.2"))).toEqual({
      "x-forwarded-for": "2001:db8::1, ::ffff:10.0.0.2",
    });
  });

  it("drops a missing, empty or malformed value", () => {
    expect(forwardedFor(headers(null))).toEqual({});
    expect(forwardedFor(headers("  "))).toEqual({});
    expect(forwardedFor(headers("203.0.113.7\r\nx-evil: 1"))).toEqual({});
    expect(forwardedFor(headers("not-an-address"))).toEqual({});
    expect(forwardedFor(headers("1".repeat(600)))).toEqual({});
  });
});
