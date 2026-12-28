import {
  BaselineLimitsProvider,
  type ControlPlaneRepository,
  type LimitsProvider,
  type PlatformBaseline,
  type StorageRepository,
} from "@pulsehook/core";
import type { Logger, PulseHookMetrics } from "@pulsehook/observability";
import type { Redis } from "@pulsehook/queue";
import { AuditService } from "./audit-service";
import { PolicyLimitsGate } from "./limits-gate";
import { PolicyService } from "./policy-service";

export interface PlatformConfig {
  baseline: PlatformBaseline;
  policy: { localTtlMs: number; maxTtlMs: number };
}

export interface Platform {
  audit: AuditService;
  entitlements: PolicyLimitsGate;
  policy: PolicyService;
}

export interface PlatformDeps {
  storage: StorageRepository;
  repo: ControlPlaneRepository;
  /** Command connection; null disables the policy cache and its invalidation bus. */
  redis: Redis | null;
  config: PlatformConfig;
  logger: Logger;
  metrics: PulseHookMetrics | null;
  /** Decides each organization's limits (ADR-027); the configured baseline when absent. */
  limits?: LimitsProvider;
  clock?: () => Date;
}

/**
 * Wires the services every deployment needs: the audit trail, the compiled
 * policy the data plane reads, and the limit checks for management writes,
 * answered from that same policy.
 */
export function buildPlatform(deps: PlatformDeps): Platform {
  const { storage, repo, config, logger, metrics } = deps;
  const audit = new AuditService(repo, logger, metrics);

  const policy = new PolicyService(
    storage,
    deps.limits ?? new BaselineLimitsProvider(config.baseline),
    {
      localTtlMs: config.policy.localTtlMs,
      maxTtlMs: config.policy.maxTtlMs,
      ...(deps.clock ? { clock: deps.clock } : {}),
    },
    logger,
    metrics,
    deps.redis,
  );

  return { audit, entitlements: new PolicyLimitsGate(policy, metrics), policy };
}
