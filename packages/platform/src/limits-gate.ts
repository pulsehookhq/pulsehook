import {
  FeatureNotAvailableError,
  GATEWAY_FEATURE_LABELS,
  GATEWAY_LIMIT_LABELS,
  NotFoundError,
  LimitExceededError,
  type EntitlementGate,
  type GatewayFeature,
  type GatewayLimit,
  type OrganizationPolicy,
  type PolicyGate,
} from "@pulsehook/core";
import type { PulseHookMetrics } from "@pulsehook/observability";

/**
 * Feature switches and resource caps, answered from the compiled policy
 * (ADR-027), so management checks and the data plane read the same limits
 * through the same cache and invalidation.
 */
export class PolicyLimitsGate implements EntitlementGate {
  constructor(
    private readonly policy: PolicyGate,
    private readonly metrics: PulseHookMetrics | null = null,
  ) {}

  async assertFeature(organizationId: string, feature: GatewayFeature): Promise<void> {
    const policy = await this.policyOf(organizationId);

    if (policy.features[feature]) return;

    this.metrics?.limitRejections.inc({ limit: feature });

    throw new FeatureNotAvailableError(
      `Not available for this organization: ${GATEWAY_FEATURE_LABELS[feature].toLowerCase()}`,
      { entitlement: feature },
    );
  }

  /** Throws when `current + adding` would exceed the cap (null = unlimited). */
  async assertWithinLimit(organizationId: string, key: GatewayLimit, current: number, adding = 1): Promise<void> {
    const limit = (await this.policyOf(organizationId)).limits[key];

    if (limit === null || current + adding <= limit) return;

    this.metrics?.limitRejections.inc({ limit: key });

    throw new LimitExceededError(`Limit reached: ${GATEWAY_LIMIT_LABELS[key]} (${limit})`, {
      entitlement: key,
      limit,
      current,
    });
  }

  private async policyOf(organizationId: string): Promise<OrganizationPolicy> {
    const policy = await this.policy.get(organizationId);

    if (!policy) throw new NotFoundError("Unknown organization");

    return policy;
  }
}
