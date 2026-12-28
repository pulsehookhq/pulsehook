import { describe, expect, it } from "vitest";
import type { DeliveryAttemptRecord } from "@pulsehook/core";
import { REDACTED } from "@pulsehook/security";
import { presentAttempt, presentDeliveryLog } from "./presenters";

const attempt = (responseBody: string | null) =>
  ({
    id: "a1",
    tenantId: "t1",
    eventId: "e1",
    targetId: "g1",
    attemptNumber: 1,
    httpStatus: 500,
    outcome: "retryable_failure",
    latencyMs: 12,
    errorCategory: "server_error",
    errorCode: "HTTP_500",
    responseHeaders: null,
    responseBody,
    isReplay: false,
    createdAt: new Date(0),
  }) as unknown as DeliveryAttemptRecord;

// The value is masked because of the field's name, so a plain placeholder proves it (and keeps secret scanners quiet).
const PLACEHOLDER = "placeholder-value";
const LEAKY = `{"error":"upstream rejected","access_token":"${PLACEHOLDER}","detail":"try again"}`;

describe("presentAttempt", () => {
  it("masks credential-shaped values in the consumer's response body", () => {
    const body = presentAttempt(attempt(LEAKY)).responseBody;

    expect(body).not.toContain(PLACEHOLDER);
    expect(body).toContain(REDACTED);
    expect(body).toContain("upstream rejected");
  });

  it("keeps a missing body missing and an ordinary body unchanged", () => {
    expect(presentAttempt(attempt(null)).responseBody).toBeNull();
    expect(presentAttempt(attempt("503 Service Unavailable")).responseBody).toBe("503 Service Unavailable");
  });

  it("gives the delivery log exactly the same masked shape", () => {
    expect(presentDeliveryLog(attempt(LEAKY))).toEqual(presentAttempt(attempt(LEAKY)));
  });
});
