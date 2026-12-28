import { describe, expect, it } from "vitest";
import { createLogger } from "@pulsehook/observability";
import {
  baselineLimits,
  FeatureNotAvailableError,
  GatewayFeature,
  GatewayLimit,
  LimitExceededError,
  TenantStatus,
  type ControlPlaneRepository,
  type LimitsProvider,
  type StorageRepository,
  type Tenant,
} from "@pulsehook/core";
import { buildPlatform, type PlatformConfig } from "./composition";

const config: PlatformConfig = {
  baseline: { payloadMaxBytes: 1_000_000, ingestRate: { perSec: 50, burst: 100 }, deliveryRate: null },
  policy: { localTtlMs: 1000, maxTtlMs: 60_000 },
};

const tenant: Tenant = {
  id: "org_1",
  name: "Acme",
  slug: "acme",
  status: TenantStatus.Active,
  statusReason: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const storage = { getTenant: async (id: string) => (id === tenant.id ? tenant : null) } as unknown as StorageRepository;
const repo = {} as unknown as ControlPlaneRepository;
const logger = createLogger({ service: "test", environment: "test", level: "silent" });

describe("buildPlatform with the configured baseline", () => {
  const platform = buildPlatform({ storage, repo, redis: null, config, logger, metrics: null });

  it("compiles an organization's policy from the platform baseline", async () => {
    const policy = await platform.policy.get(tenant.id);

    expect(policy?.ingest.allowed).toBe(true);
    expect(policy?.payloadMaxBytes).toBe(config.baseline.payloadMaxBytes);
    expect(policy?.ingestRate).toEqual(config.baseline.ingestRate);
    expect(policy?.extension).toBeNull();
  });

  it("returns null for an unknown organization", async () => {
    expect(await platform.policy.get("missing")).toBeNull();
  });

  it("caps nothing and switches every feature on", async () => {
    await expect(
      platform.entitlements.assertWithinLimit(tenant.id, GatewayLimit.Sources, 10_000),
    ).resolves.toBeUndefined();

    await expect(platform.entitlements.assertFeature(tenant.id, GatewayFeature.Replay)).resolves.toBeUndefined();
  });
});

describe("buildPlatform with a limits provider", () => {
  const limits: LimitsProvider = {
    limitsFor: async () => ({
      ...baselineLimits(config.baseline),
      limits: { ...baselineLimits(config.baseline).limits, "targets.max": 2 },
      features: { "replay.enabled": false },
      extension: { allowance: 10 },
    }),
  };

  const platform = buildPlatform({ storage, repo, redis: null, config, logger, metrics: null, limits });

  it("compiles the provider's limits and data into the policy", async () => {
    const policy = await platform.policy.get(tenant.id);

    expect(policy?.limits["targets.max"]).toBe(2);
    expect(policy?.extension).toEqual({ allowance: 10 });
  });

  it("enforces the provider's caps and switches", async () => {
    await expect(platform.entitlements.assertWithinLimit(tenant.id, GatewayLimit.Targets, 1)).resolves.toBeUndefined();

    await expect(platform.entitlements.assertWithinLimit(tenant.id, GatewayLimit.Targets, 2)).rejects.toBeInstanceOf(
      LimitExceededError,
    );

    await expect(platform.entitlements.assertFeature(tenant.id, GatewayFeature.Replay)).rejects.toBeInstanceOf(
      FeatureNotAvailableError,
    );
  });
});
