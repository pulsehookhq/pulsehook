/**
 * The compiled organization policy (ADR-018): everything the data plane
 * needs to admit a webhook or run a delivery, in one small, cacheable JSON
 * object. The data plane never asks why a limit applies; the control plane
 * compiles this from the organization and its limits (ADR-027) and
 * invalidates it when either changes.
 */
import { type ValueOf } from "../const-enum";
import type { OrganizationStatus } from "../entities";
import { TenantStatus } from "../entities";
import type { BlockedResponse, GatewayFeature, GatewayLimit, OrganizationLimits, RateValue } from "./limits";

export const POLICY_VERSION = 2;

/** Why the organization itself is blocked. */
export const OrganizationBlockReason = {
  Suspended: "organization_suspended",
  Deleted: "organization_deleted",
} as const;

export type OrganizationBlockReason = ValueOf<typeof OrganizationBlockReason>;

export interface OrganizationPolicy {
  version: typeof POLICY_VERSION;
  organizationId: string;
  organizationStatus: OrganizationStatus;
  /** `reason` is an OrganizationBlockReason or the limits provider's own; `response` is set for the provider's. */
  ingest: { allowed: boolean; reason: string | null; response: BlockedResponse | null };
  delivery: { allowed: boolean; reason: OrganizationBlockReason | null };
  payloadMaxBytes: number | null;
  /** Null: use the platform default bucket from configuration. */
  ingestRate: RateValue | null;
  deliveryRate: RateValue | null;
  deliveryConcurrency: number | null;
  limits: Record<GatewayLimit, number | null>;
  features: Record<GatewayFeature, boolean>;
  /** The limits provider's own data for its data-plane hooks; the gateway never reads it. */
  extension: Record<string, unknown> | null;
  compiledAt: string;
  /** The policy is stale after this instant even without an invalidation (a limit that changes by itself). */
  expiresAt: string;
}

function organizationBlock(status: OrganizationStatus): OrganizationBlockReason | null {
  if (status === TenantStatus.Deleted) return OrganizationBlockReason.Deleted;

  if (status === TenantStatus.Suspended) return OrganizationBlockReason.Suspended;

  return null;
}

/**
 * A suspended or deleted organization refuses new webhooks and holds its
 * deliveries, whatever its limits say. Otherwise the provider may still
 * refuse new webhooks; accepted events are always delivered.
 */
export function compilePolicy(input: {
  organization: { id: string; status: OrganizationStatus };
  limits: OrganizationLimits;
  now: Date;
  maxTtlMs: number;
}): OrganizationPolicy {
  const { limits, now } = input;
  const blocked = organizationBlock(input.organization.status);
  const providerBlock = blocked ? null : limits.ingestBlock;
  const ttlEnd = now.getTime() + input.maxTtlMs;
  const expiresAt = limits.changesAt && limits.changesAt.getTime() < ttlEnd ? limits.changesAt.getTime() : ttlEnd;

  return {
    version: POLICY_VERSION,
    organizationId: input.organization.id,
    organizationStatus: input.organization.status,
    ingest: {
      allowed: !blocked && !providerBlock,
      reason: blocked ?? providerBlock?.reason ?? null,
      response: providerBlock?.response ?? null,
    },
    delivery: { allowed: !blocked, reason: blocked },
    payloadMaxBytes: limits.payloadMaxBytes,
    ingestRate: limits.ingestRate,
    deliveryRate: limits.deliveryRate,
    deliveryConcurrency: limits.deliveryConcurrency,
    limits: limits.limits,
    features: limits.features,
    extension: limits.extension,
    compiledAt: now.toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

export function isPolicyFresh(policy: OrganizationPolicy, now: Date): boolean {
  return policy.version === POLICY_VERSION && Date.parse(policy.expiresAt) > now.getTime();
}
