import type { GatewayFeature, GatewayLimit } from "./limits";
import type { OrganizationPolicy } from "./policy";
import type { AuditActorType } from "./entities";

/**
 * Control plane → data plane notifications (ADR-018). Each one means "the
 * compiled policy of this organization may have changed": every API and
 * worker process drops its in-process copy, and the next request
 * recompiles. Carries identifiers only. `organizationId` is
 * ALL_ORGANIZATIONS for changes that can affect any organization (a change
 * to limits shared by many). Consumers only use the event to evict caches, so
 * the set is open: an extension publishes its own names.
 */
export const ControlEventName = {
  PolicyInvalidated: "policy.invalidated",
  OrganizationSuspended: "organization.suspended",
  OrganizationReactivated: "organization.reactivated",
  OrganizationDeleted: "organization.deleted",
  TargetUpdated: "target.updated",
  SourceUpdated: "source.updated",
  SourceRevoked: "source.revoked",
  ApiKeyRevoked: "api_key.revoked",
} as const;

export type ControlEventType =
  (typeof ControlEventName)[keyof typeof ControlEventName] | (string & Record<never, never>);

export interface AuditActor {
  type: AuditActorType;
  /** User id, API key id, operator key name, or null for the system. */
  id: string | null;
  /** Human-readable label stored with the entry (email, key name). Not written to logs. */
  label: string;
}

export interface AuditEntry {
  organizationId: string | null;
  actor: AuditActor;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown> | null;
  ipAddress?: string | null;
  requestId?: string | null;
}

/** A quota reservation to give back if the event was not stored (a duplicate, a failed write). Opaque to the gateway. */
export interface QuotaHold {
  organizationId: string;
}

/** Compiled, cached per-organization policy that gates ingest and delivery. */
export interface PolicyGate {
  get(organizationId: string): Promise<OrganizationPolicy | null>;
  invalidate(organizationId: string, type?: ControlEventType, resourceId?: string): Promise<void>;
}

/** The organization's feature switches and resource caps (ADR-027); rejects with a domain error when one applies. */
export interface EntitlementGate {
  assertFeature(organizationId: string, feature: GatewayFeature): Promise<void>;
  assertWithinLimit(organizationId: string, key: GatewayLimit, current: number, adding?: number): Promise<void>;
}

/** Usage quotas on the ingest path. */
export interface QuotaGate {
  /** Rejects when the organization has no allowance left for another webhook. */
  precheck(policy: OrganizationPolicy): Promise<void>;
  /** Takes the allowance for one accepted webhook; given back with `release` when the event is not stored. */
  reserve(policy: OrganizationPolicy): Promise<QuotaHold | null>;
  release(hold: QuotaHold | null): Promise<void>;
}

export interface AuditSink {
  record(entry: AuditEntry): Promise<void>;
}

/**
 * Everything the gateway itself needs from the platform layer. The ingestion
 * and management services depend on this and nothing else from the control
 * plane, so the layer behind it can be swapped.
 */
export interface PlatformServices {
  policy: PolicyGate;
  entitlements: EntitlementGate;
  /** Null when usage quotas are not enforced. */
  quota: QuotaGate | null;
  audit: AuditSink;
}
