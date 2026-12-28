import { describe, expect, it } from "vitest";
import { SsrfBlockedError } from "@pulsehook/core";
import { DnsResolutionError, RequestDeadlineError } from "@pulsehook/security";
import { attemptErrorCode, classifyError, classifyResponse } from "./failure-classifier";

const withCode = (code: string) => Object.assign(new Error(code), { code });

describe("classifyResponse", () => {
  it("treats 2xx as success", () => {
    expect(classifyResponse(204)).toEqual({ outcome: "success", category: null, retryable: false });
  });

  it.each([408, 429, 500, 502, 503, 504])("retries HTTP %i", (status) => {
    expect(classifyResponse(status)).toMatchObject({ outcome: "retryable_failure", retryable: true });
  });

  it.each([400, 401, 403, 404, 422])("does not retry HTTP %i", (status) => {
    expect(classifyResponse(status)).toMatchObject({
      outcome: "permanent_failure",
      category: "http_4xx",
      retryable: false,
    });
  });
});

describe("classifyError", () => {
  it("never retries an SSRF block", () => {
    expect(classifyError(new SsrfBlockedError("blocked"))).toEqual({
      outcome: "ssrf_blocked",
      category: "ssrf_blocked",
      retryable: false,
    });

    expect(classifyError(new SsrfBlockedError("Destination is not a valid URL: x"))).toMatchObject({
      category: "malformed_destination",
      retryable: false,
    });
  });

  it("retries DNS resolution failures as transient", () => {
    expect(classifyError(new DnsResolutionError("EAI_AGAIN", "h", "EAI_AGAIN"))).toMatchObject({
      category: "dns_transient",
      retryable: true,
    });
  });

  it("maps undici/socket error codes", () => {
    expect(classifyError(withCode("UND_ERR_CONNECT_TIMEOUT"))).toMatchObject({
      outcome: "timeout",
      category: "connect_timeout",
      retryable: true,
    });

    expect(classifyError(withCode("UND_ERR_HEADERS_TIMEOUT"))).toMatchObject({
      outcome: "timeout",
      category: "request_timeout",
    });

    expect(classifyError(withCode("ECONNRESET"))).toMatchObject({ category: "connection_reset", retryable: true });
    expect(classifyError(withCode("ECONNREFUSED"))).toMatchObject({ category: "connection_refused", retryable: true });
  });

  it("retries a request that ran out its whole deadline as a timeout", () => {
    expect(classifyError(new RequestDeadlineError(15_000))).toEqual({
      outcome: "timeout",
      category: "request_timeout",
      retryable: true,
    });

    expect(attemptErrorCode(null, new RequestDeadlineError(15_000))).toBe("RequestDeadlineError");
  });

  it("reads codes from error.cause (undici wraps socket errors)", () => {
    const wrapped = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } });

    expect(classifyError(wrapped)).toMatchObject({ category: "connection_reset" });
  });

  it("retries unknown errors rather than dead-lettering on an unrecognized failure", () => {
    expect(classifyError(new Error("???"))).toMatchObject({ category: "unknown", retryable: true });
  });
});

describe("attemptErrorCode", () => {
  it("uses HTTP_<status> when the consumer responded", () => {
    expect(attemptErrorCode({ statusCode: 502 }, undefined)).toBe("HTTP_502");
  });

  it("uses the network error code, falling back to the error name", () => {
    expect(attemptErrorCode(null, withCode("ECONNREFUSED"))).toBe("ECONNREFUSED");
    expect(attemptErrorCode(null, new Error("boom"))).toBe("Error");
  });

  it("is null when nothing failed", () => {
    expect(attemptErrorCode(null, undefined)).toBeNull();
  });
});
