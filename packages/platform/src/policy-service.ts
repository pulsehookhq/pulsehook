import {
  compilePolicy,
  ControlEventName,
  type ControlEventType,
  type LimitsProvider,
  type OrganizationPolicy,
  type PolicyGate,
  type StorageRepository,
} from "@pulsehook/core";
import type { Logger, PulseHookMetrics } from "@pulsehook/observability";
import { ALL_ORGANIZATIONS, ControlBus, PolicyCache, type ControlEvent, type Redis } from "@pulsehook/queue";

export interface PolicyServiceOptions {
  /** In-process cache lifetime; also the staleness bound if an invalidation message is lost. */
  localTtlMs: number;
  /** Upper bound on a compiled policy's life even when nothing changes. */
  maxTtlMs: number;
  clock?: () => Date;
}

/**
 * The control plane's side of the policy boundary (ADR-018): compiles an
 * organization's policy from its status and its limits (ADR-027) and serves
 * it through the two-level PolicyCache. The data plane calls `get()`; every
 * write that can change a policy calls `invalidate()`.
 */
export class PolicyService implements PolicyGate {
  private readonly cache: PolicyCache | null;
  private readonly bus: ControlBus | null;
  private readonly clock: () => Date;

  constructor(
    private readonly storage: StorageRepository,
    private readonly limits: LimitsProvider,
    private readonly opts: PolicyServiceOptions,
    private readonly logger: Logger,
    private readonly metrics: PulseHookMetrics | null = null,
    redis: Redis | null = null,
  ) {
    this.clock = opts.clock ?? (() => new Date());

    this.cache = redis
      ? new PolicyCache(redis, (id) => this.compile(id), {
          localTtlMs: opts.localTtlMs,
          clock: () => this.clock().getTime(),
          onLookup: (result) => this.metrics?.policyCache.inc({ result }),
        })
      : null;

    this.bus = redis ? new ControlBus(redis) : null;
  }

  /** Builds the policy from the database and the limits provider. */
  async compile(organizationId: string): Promise<OrganizationPolicy | null> {
    const org = await this.storage.getTenant(organizationId);

    if (!org) return null;

    const now = this.clock();
    const limits = await this.limits.limitsFor(org, now);

    return compilePolicy({ organization: org, limits, now, maxTtlMs: this.opts.maxTtlMs });
  }

  async get(organizationId: string): Promise<OrganizationPolicy | null> {
    if (!this.cache) {
      this.metrics?.policyCache.inc({ result: "load" });

      return this.compile(organizationId);
    }

    return this.cache.get(organizationId);
  }

  /** Drops the organization's policy everywhere and tells every other process to do the same. */
  async invalidate(
    organizationId: string,
    type: ControlEventType = ControlEventName.PolicyInvalidated,
    resourceId?: string,
  ): Promise<void> {
    await this.cache?.invalidate(organizationId);
    await this.bus?.publish({ type, organizationId, ...(resourceId ? { resourceId } : {}) });
    this.logger.debug({ organizationId, type }, "organization policy invalidated");
  }

  /** Drops every organization's policy (a change to shared limits can affect any of them), here and in every other process. */
  async invalidateAll(type: ControlEventType = ControlEventName.PolicyInvalidated, resourceId?: string): Promise<void> {
    await this.cache?.invalidateAll();
    await this.bus?.publish({ type, organizationId: ALL_ORGANIZATIONS, ...(resourceId ? { resourceId } : {}) });
    this.logger.debug({ type }, "all organization policies invalidated");
  }

  /**
   * Evicts in-process copies when another process publishes an invalidation; `onEvent` lets other in-process caches
   * (the API's source lookups) follow the same signal. `subscriber` must be a dedicated connection.
   */
  async listen(subscriber: Redis, onEvent?: (event: ControlEvent) => void): Promise<() => Promise<void>> {
    return ControlBus.subscribe(subscriber, (event) => {
      if (event.organizationId === ALL_ORGANIZATIONS) this.cache?.clearLocal();
      else this.cache?.evictLocal(event.organizationId);

      onEvent?.(event);
    });
  }
}
