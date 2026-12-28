import * as core from "@pulsehook/core";
import { describe, expect, it } from "vitest";
import * as dashboard from "./constants";

/**
 * The dashboard mirrors the API's wire values instead of importing the backend
 * packages at runtime (lib/constants.ts). This suite is the guard against the
 * two drifting: every mirrored constant must hold exactly the values, under
 * exactly the member names, that `@pulsehook/core` defines.
 */
const MIRRORS: Array<[dashboardName: keyof typeof dashboard, coreName: keyof typeof core]> = [
  ["TenantStatus", "TenantStatus"],
  ["OperatorRole", "OperatorRole"],
  ["EventStatus", "EventProcessingStatus"],
  ["DeliveryOutcome", "DeliveryOutcome"],
  ["CircuitBreakerState", "CircuitBreakerState"],
  ["EnvironmentType", "EnvironmentType"],
  ["ApiKeyStatus", "ApiKeyStatus"],
  ["PrincipalKind", "PrincipalKind"],
];

describe("dashboard constants mirror @pulsehook/core", () => {
  it.each(MIRRORS)("%s matches core's %s", (dashboardName, coreName) => {
    expect(dashboard[dashboardName]).toEqual(core[coreName]);
  });

  it("lists every exported const object, so a new one cannot skip the check", () => {
    const mirrored = new Set(MIRRORS.map(([name]) => name));
    // `ActivationState` is dashboard-only (badge labels for an `active` boolean), and `valuesOf` is a helper.
    const dashboardOnly = new Set(["ActivationState", "valuesOf"]);
    const exported = Object.keys(dashboard).filter((name) => !dashboardOnly.has(name));

    expect([...mirrored].sort()).toEqual(exported.sort());
  });
});
