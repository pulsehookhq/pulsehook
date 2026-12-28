/**
 * Organization limits (ADR-027): what the gateway enforces for one
 * organization. The gateway knows the limits, never why they apply; an
 * extension decides them through a LimitsProvider, and the open build uses
 * the platform's configured baseline.
 */
import { type ValueOf } from "../const-enum";
import type { Tenant } from "../entities";

/** A token bucket: sustained events per second and burst size. */
export interface RateValue {
  perSec: number;
  burst: number;
}

/** Resource counts the gateway caps when they are created. */
export const GatewayLimit = {
  Targets: "targets.max",
  Sources: "sources.max",
  Projects: "projects.max",
  Environments: "environments.max",
} as const;

export type GatewayLimit = ValueOf<typeof GatewayLimit>;

/** Gateway features an organization can be without. */
export const GatewayFeature = { Replay: "replay.enabled" } as const;

export type GatewayFeature = ValueOf<typeof GatewayFeature>;

/** Human-readable names, for error messages. */
export const GATEWAY_LIMIT_LABELS: Record<GatewayLimit, string> = {
  "targets.max": "Delivery targets",
  "sources.max": "Webhook sources",
  "projects.max": "Projects",
  "environments.max": "Environments across all projects",
};

export const GATEWAY_FEATURE_LABELS: Record<GatewayFeature, string> = {
  "replay.enabled": "Replay of events and dead letters",
};

/** The platform's configured limits, which apply when nothing else decides them. */
export interface PlatformBaseline {
  payloadMaxBytes: number;
  ingestRate: RateValue;
  deliveryRate: RateValue | null;
}

/** What the sender of a refused webhook receives. */
export interface BlockedResponse {
  code: string;
  message: string;
  httpStatus: number;
}

/** An organization's limits as the gateway enforces them. `null` means unlimited, or the configured default bucket for rates. */
export interface OrganizationLimits {
  payloadMaxBytes: number | null;
  ingestRate: RateValue | null;
  deliveryRate: RateValue | null;
  deliveryConcurrency: number | null;
  limits: Record<GatewayLimit, number | null>;
  features: Record<GatewayFeature, boolean>;
  /** Refuse new webhooks for a reason of the provider's; the organization's own status is handled by the gateway. */
  ingestBlock: { reason: string; response: BlockedResponse } | null;
  /** When these limits change by themselves (a grace period or a grant ends); the compiled policy expires then. */
  changesAt: Date | null;
  /** JSON the provider compiles into the policy for its own data-plane hooks (a quota gate). The gateway never reads it. */
  extension: Record<string, unknown> | null;
}

/** Decides an organization's limits. Called when its policy is compiled; may create state they depend on. */
export interface LimitsProvider {
  limitsFor(organization: Tenant, now: Date): Promise<OrganizationLimits>;
}

/** The open build's limits: the configured payload size and rates, no resource caps, every feature on. */
export function baselineLimits(baseline: PlatformBaseline): OrganizationLimits {
  return {
    payloadMaxBytes: baseline.payloadMaxBytes,
    ingestRate: baseline.ingestRate,
    deliveryRate: baseline.deliveryRate,
    deliveryConcurrency: null,
    limits: { "targets.max": null, "sources.max": null, "projects.max": null, "environments.max": null },
    features: { "replay.enabled": true },
    ingestBlock: null,
    changesAt: null,
    extension: null,
  };
}

export class BaselineLimitsProvider implements LimitsProvider {
  constructor(private readonly baseline: PlatformBaseline) {}

  limitsFor(): Promise<OrganizationLimits> {
    return Promise.resolve(baselineLimits(this.baseline));
  }
}
