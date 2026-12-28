import type { WebhookSource, WebhookSourceSecret } from "@pulsehook/core";
import type { PulseHookMetrics } from "@pulsehook/observability";
import { ALL_ORGANIZATIONS, type ControlEvent } from "@pulsehook/queue";

export interface CachedSource {
  source: WebhookSource;
  /** Still the encrypted envelope: nothing decrypted is ever kept here. */
  secretRecord: WebhookSourceSecret;
}

interface Entry {
  value: CachedSource;
  expiresAt: number;
}

/**
 * A few seconds of in-process memory for the two reads every webhook makes
 * (the source, and its encrypted signing secret), which measured about 5 ms
 * of a ~29 ms ingest (Performance §4).
 *
 * Correctness first: only active sources are cached, the caller still checks
 * that the source belongs to the tenant the request named, and an entry is
 * dropped as soon as anything can have changed it:
 *  - this process evicts synchronously when a source is edited or revoked, so
 *    the very next webhook sees it (read-your-writes);
 *  - other processes evict when the control bus announces a change for the
 *    organization (any event for it, since sources are edited rarely);
 *  - the TTL is the backstop for a pub/sub message that never arrived, so a
 *    revoked source can be accepted for at most `ttlMs` after a missed message.
 * A TTL of 0 turns the cache off. Memory is bounded by `maxEntries`.
 */
export class SourceLookupCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly metrics: PulseHookMetrics | null = null,
    private readonly clock: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.ttlMs > 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get(sourceId: string): CachedSource | null {
    if (!this.enabled) return null;

    const entry = this.entries.get(sourceId);

    if (!entry || entry.expiresAt <= this.clock()) {
      if (entry) this.entries.delete(sourceId);

      this.metrics?.sourceCache.inc({ result: "miss" });

      return null;
    }

    this.metrics?.sourceCache.inc({ result: "hit" });

    return entry.value;
  }

  set(sourceId: string, value: CachedSource): void {
    if (!this.enabled) return;

    this.entries.delete(sourceId);
    this.entries.set(sourceId, { value, expiresAt: this.clock() + this.ttlMs });

    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;

      if (oldest === undefined) break;

      this.entries.delete(oldest);
    }
  }

  evictSource(sourceId: string): void {
    this.entries.delete(sourceId);
  }

  evictOrganization(organizationId: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.value.source.tenantId === organizationId) this.entries.delete(id);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  /** Other processes announce changes on the control bus (ADR-018). */
  handleControlEvent(event: ControlEvent): void {
    if (event.organizationId === ALL_ORGANIZATIONS) this.clear();
    else this.evictOrganization(event.organizationId);
  }
}
