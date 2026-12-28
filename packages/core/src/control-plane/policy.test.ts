import { describe, expect, it } from "vitest";
import { HttpStatusCode } from "../http-status";
import { MS_PER_DAY, MS_PER_HOUR, utcDay } from "../time";
import { baselineLimits, type OrganizationLimits } from "./limits";
import { compilePolicy, isPolicyFresh, OrganizationBlockReason } from "./policy";

const now = new Date("2026-09-21T12:00:00Z");
const baseline = { payloadMaxBytes: 1_000_000, ingestRate: { perSec: 50, burst: 100 }, deliveryRate: null };

function compile(status: "active" | "suspended" | "deleted", limits: OrganizationLimits = baselineLimits(baseline)) {
  return compilePolicy({ organization: { id: "org", status }, limits, now, maxTtlMs: MS_PER_DAY });
}

describe("compiled policy", () => {
  it("carries the baseline limits of the open build, with every feature on and no caps", () => {
    const policy = compile("active");

    expect(policy).toMatchObject({
      organizationId: "org",
      ingest: { allowed: true, reason: null, response: null },
      delivery: { allowed: true, reason: null },
      payloadMaxBytes: 1_000_000,
      ingestRate: { perSec: 50, burst: 100 },
      deliveryRate: null,
      deliveryConcurrency: null,
      limits: { "targets.max": null, "sources.max": null, "projects.max": null, "environments.max": null },
      features: { "replay.enabled": true },
      extension: null,
    });

    expect(policy.expiresAt).toBe(new Date(now.getTime() + MS_PER_DAY).toISOString());
    expect(isPolicyFresh(policy, now)).toBe(true);
    expect(JSON.stringify(policy).length).toBeLessThan(1_000);
  });

  it("blocks a suspended or deleted organization whatever its limits say", () => {
    for (const [status, reason] of [
      ["suspended", OrganizationBlockReason.Suspended],
      ["deleted", OrganizationBlockReason.Deleted],
    ] as const) {
      const policy = compile(status);

      expect(policy.ingest).toEqual({ allowed: false, reason, response: null });
      expect(policy.delivery).toEqual({ allowed: false, reason });
    }
  });

  it("lets the limits provider refuse new webhooks while accepted events are still delivered", () => {
    const response = {
      code: "ACCOUNT_ON_HOLD",
      message: "The account is on hold",
      httpStatus: HttpStatusCode.Forbidden,
    };

    const policy = compile("active", { ...baselineLimits(baseline), ingestBlock: { reason: "on_hold", response } });

    expect(policy.ingest).toEqual({ allowed: false, reason: "on_hold", response });
    expect(policy.delivery.allowed).toBe(true);

    expect(
      compile("suspended", { ...baselineLimits(baseline), ingestBlock: { reason: "on_hold", response } }).ingest,
    ).toEqual({ allowed: false, reason: OrganizationBlockReason.Suspended, response: null });
  });

  it("expires when the provider's limits change by themselves, and carries its data untouched", () => {
    const changesAt = new Date(now.getTime() + MS_PER_HOUR);

    const policy = compile("active", {
      ...baselineLimits(baseline),
      changesAt,
      extension: { level: "x", allowance: [1, 2] },
    });

    expect(policy.expiresAt).toBe(changesAt.toISOString());
    expect(isPolicyFresh(policy, changesAt)).toBe(false);
    expect(policy.extension).toEqual({ level: "x", allowance: [1, 2] });
  });

  it("is recompiled after a format change", () => {
    expect(isPolicyFresh({ ...compile("active"), version: 1 as never }, now)).toBe(false);
  });
});

describe("utcDay", () => {
  it("is the start of the UTC day", () => {
    expect(utcDay(new Date("2026-08-05T23:59:59Z"))).toEqual(new Date("2026-08-05T00:00:00Z"));
  });
});
