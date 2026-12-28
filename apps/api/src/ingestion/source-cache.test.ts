import { describe, expect, it } from "vitest";
import type { WebhookSource, WebhookSourceSecret } from "@pulsehook/core";
import { SourceLookupCache, type CachedSource } from "./source-cache";

const entry = (id: string, tenantId: string): CachedSource => ({
  source: { id, tenantId, active: true } as WebhookSource,
  secretRecord: { id } as unknown as WebhookSourceSecret,
});

describe("SourceLookupCache", () => {
  it("returns an entry until its TTL passes", () => {
    let now = 1_000;
    const cache = new SourceLookupCache(5_000, 10, null, () => now);

    cache.set("s1", entry("s1", "t1"));
    expect(cache.get("s1")?.source.id).toBe("s1");
    now += 4_999;
    expect(cache.get("s1")).not.toBeNull();
    now += 2;
    expect(cache.get("s1")).toBeNull();
    expect(cache.size).toBe(0);
  });

  it("is off with a TTL of zero", () => {
    const cache = new SourceLookupCache(0, 10);

    cache.set("s1", entry("s1", "t1"));
    expect(cache.enabled).toBe(false);
    expect(cache.get("s1")).toBeNull();
    expect(cache.size).toBe(0);
  });

  it("evicts a source, or every source of an organization, or everything", () => {
    const cache = new SourceLookupCache(5_000, 10);

    cache.set("a1", entry("a1", "orgA"));
    cache.set("a2", entry("a2", "orgA"));
    cache.set("b1", entry("b1", "orgB"));
    cache.evictSource("a1");
    expect(cache.get("a1")).toBeNull();
    expect(cache.get("a2")).not.toBeNull();
    cache.evictOrganization("orgA");
    expect(cache.get("a2")).toBeNull();
    expect(cache.get("b1")).not.toBeNull();
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it("reacts to control-bus events: one organization, or all of them", () => {
    const cache = new SourceLookupCache(5_000, 10);

    cache.set("a1", entry("a1", "orgA"));
    cache.set("b1", entry("b1", "orgB"));
    cache.handleControlEvent({ type: "source.updated", organizationId: "orgA", at: "" });
    expect(cache.get("a1")).toBeNull();
    expect(cache.get("b1")).not.toBeNull();
    cache.handleControlEvent({ type: "policy.invalidated", organizationId: "*", at: "" });
    expect(cache.size).toBe(0);
  });

  it("stays within its size limit, dropping the oldest entries first", () => {
    const cache = new SourceLookupCache(5_000, 3);

    for (const id of ["s1", "s2", "s3", "s4"]) cache.set(id, entry(id, "t"));

    expect(cache.size).toBe(3);
    expect(cache.get("s1")).toBeNull();
    expect(cache.get("s4")).not.toBeNull();
  });
});
