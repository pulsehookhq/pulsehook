import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type EncryptionEnvelope,
  type StorageRepository,
  EventProcessingStatus,
  TenantStatus,
  CircuitBreakerState,
  OutboxStatus,
  DeliveryOrigin,
  DeliveryOutcome,
  MS_PER_HOUR,
} from "@pulsehook/core";

/**
 * Behavioral contract every StorageRepository adapter must satisfy. Run by
 * both the PostgreSQL and MongoDB integration suites against real
 * containers, so "both drivers behave identically" is an executed claim,
 * not a documentation claim (spec §24.2).
 */
export function runStorageContract(
  name: string,
  setup: () => Promise<{ repo: StorageRepository; teardown: () => Promise<void> }>,
): void {
  describe(`StorageRepository contract: ${name}`, () => {
    let repo: StorageRepository;
    let teardown: () => Promise<void> = async () => undefined;

    const fakeEnvelope: EncryptionEnvelope = {
      version: 1,
      algorithm: "AES-256-GCM",
      keyId: "test-key",
      iv: Buffer.alloc(12, 1).toString("base64"),
      ciphertext: Buffer.from("ciphertext").toString("base64"),
      authTag: Buffer.alloc(16, 2).toString("base64"),
    };

    let uniq = 0;
    const key = (prefix: string) => `${prefix}-${Date.now()}-${++uniq}`;

    const eventInput = (tenantId: string, webhookSourceId: string, idempotencyKey: string, payloadHash = "h") => ({
      tenantId,
      webhookSourceId,
      provider: "generic",
      eventType: "order.created",
      externalEventId: null,
      idempotencyKey,
      payloadCiphertext: fakeEnvelope,
      payloadMetadata: { contentType: "application/json", sizeBytes: 42, headerNames: ["content-type"] },
      payloadHash,
    });

    /** Tenant + source + one active target + one event (with one outbox row). */
    async function seed(tenantName: string) {
      const tenant = await repo.createTenant({ name: tenantName });

      const source = await repo.createWebhookSource({
        tenantId: tenant.id,
        provider: "generic",
        name: "src",
        secretCiphertext: fakeEnvelope,
      });

      const target = await repo.createDeliveryTarget({
        tenantId: tenant.id,
        name: "t",
        destinationUrl: "https://example.com",
      });

      const created = await repo.createEventWithOutbox(eventInput(tenant.id, source.id, key("seed")));

      if (!created) throw new Error("seed event unexpectedly deduplicated");

      return { tenant, source, target, event: created.event, outbox: created.outboxRecords };
    }

    beforeAll(async () => {
      const ctx = await setup();

      repo = ctx.repo;
      teardown = ctx.teardown;
    }, 180_000);

    afterAll(async () => {
      await teardown();
    });

    it("ping() returns true against a live database", async () => {
      expect(await repo.ping()).toBe(true);
    });

    it("updates/deletes of nonexistent records throw the domain NotFoundError (not a driver error)", async () => {
      const notFound = { code: "NOT_FOUND" };

      await expect(repo.updateTenant("missing-id", { name: "x" })).rejects.toMatchObject(notFound);
      await expect(repo.updateDeliveryTarget("missing-id", { active: false })).rejects.toMatchObject(notFound);
      await expect(repo.deleteDeliveryTarget("missing-id")).rejects.toMatchObject(notFound);
      await expect(repo.updateEventStatus("missing-id", EventProcessingStatus.Queued)).rejects.toMatchObject(notFound);
      await expect(repo.markOutboxPublished("missing-id")).rejects.toMatchObject(notFound);
      await expect(repo.markOutboxFailed("missing-id", "x")).rejects.toMatchObject(notFound);
    });

    describe("tenants", () => {
      it("creates and fetches a tenant", async () => {
        const tenant = await repo.createTenant({ name: "Acme Inc" });

        expect(tenant.status).toBe("active");
        expect(tenant.createdAt).toBeInstanceOf(Date);
        const fetched = await repo.getTenant(tenant.id);

        expect(fetched?.name).toBe("Acme Inc");
      });

      it("returns null for a nonexistent tenant", async () => {
        expect(await repo.getTenant("nonexistent-id")).toBeNull();
      });

      it("updates tenant status", async () => {
        const tenant = await repo.createTenant({ name: "ToSuspend" });
        const updated = await repo.updateTenant(tenant.id, { status: TenantStatus.Suspended });

        expect(updated.status).toBe("suspended");
        expect((await repo.getTenant(tenant.id))?.status).toBe("suspended");
      });

      it("paginates tenants with cursor-based pagination", async () => {
        for (let i = 0; i < 5; i++) {
          await repo.createTenant({ name: `PageTenant-${i}` });
        }

        const page1 = await repo.listTenants({ limit: 2 });

        expect(page1.items).toHaveLength(2);
        expect(page1.nextCursor).not.toBeNull();

        const page2 = await repo.listTenants({ limit: 2, cursor: page1.nextCursor! });

        expect(page2.items).toHaveLength(2);
        const page1Ids = new Set(page1.items.map((t) => t.id));

        for (const item of page2.items) expect(page1Ids.has(item.id)).toBe(false);
      });

      it("full cursor traversal visits every tenant exactly once, newest first, and terminates", async () => {
        const seen: string[] = [];
        const createdAts: number[] = [];
        let cursor: string | undefined;

        for (let guard = 0; guard < 1000; guard++) {
          const page = await repo.listTenants({ limit: 3, cursor });

          seen.push(...page.items.map((t) => t.id));
          createdAts.push(...page.items.map((t) => t.createdAt.getTime()));

          if (!page.nextCursor) break;

          cursor = page.nextCursor;
        }

        expect(new Set(seen).size).toBe(seen.length);

        for (let i = 1; i < createdAts.length; i++) expect(createdAts[i]!).toBeLessThanOrEqual(createdAts[i - 1]!);

        const unpaged = await repo.listTenants({ limit: 200 });

        expect(seen.length).toBe(unpaged.items.length);
      });
    });

    describe("webhook sources", () => {
      it("creates a webhook source and retrieves its secret envelope", async () => {
        const tenant = await repo.createTenant({ name: "SourceTenant" });

        const source = await repo.createWebhookSource({
          tenantId: tenant.id,
          provider: "github",
          name: "main-org",
          secretCiphertext: fakeEnvelope,
          allowedEventTypes: ["push", "pull_request"],
        });

        expect(source.allowedEventTypes).toEqual(["push", "pull_request"]);
        expect(source.active).toBe(true);

        const secret = await repo.getWebhookSourceSecret(source.id);

        expect(secret).toEqual({ webhookSourceId: source.id, secretCiphertext: fakeEnvelope });
      });

      it("returns null allowedEventTypes when none were configured", async () => {
        const tenant = await repo.createTenant({ name: "NoFilterTenant" });

        const source = await repo.createWebhookSource({
          tenantId: tenant.id,
          provider: "stripe",
          name: "s",
          secretCiphertext: fakeEnvelope,
        });

        expect(source.allowedEventTypes).toBeNull();
        expect((await repo.getWebhookSource(source.id))?.allowedEventTypes).toBeNull();
      });

      it("returns null for a nonexistent source / secret", async () => {
        expect(await repo.getWebhookSource("missing")).toBeNull();
        expect(await repo.getWebhookSourceSecret("missing")).toBeNull();
      });

      it("lists webhook sources scoped to the tenant", async () => {
        const a = await repo.createTenant({ name: "SrcListA" });
        const b = await repo.createTenant({ name: "SrcListB" });

        const sa = await repo.createWebhookSource({
          tenantId: a.id,
          provider: "generic",
          name: "a",
          secretCiphertext: fakeEnvelope,
        });

        await repo.createWebhookSource({
          tenantId: b.id,
          provider: "generic",
          name: "b",
          secretCiphertext: fakeEnvelope,
        });

        const list = await repo.listWebhookSources(a.id, { limit: 10 });

        expect(list.items.map((s) => s.id)).toEqual([sa.id]);
        expect(list.nextCursor).toBeNull();
      });
    });

    describe("delivery targets", () => {
      it("creates a delivery target and lists it as active", async () => {
        const tenant = await repo.createTenant({ name: "TargetTenant" });

        const target = await repo.createDeliveryTarget({
          tenantId: tenant.id,
          name: "primary",
          destinationUrl: "https://example.com/hook",
        });

        expect(target.active).toBe(true);
        expect(target.timeoutMs).toBe(15000);
        expect(target.circuitBreakerSnapshot).toBeNull();

        const active = await repo.listActiveDeliveryTargets(tenant.id);

        expect(active.map((t) => t.id)).toContain(target.id);
      });

      it("round-trips retry policy overrides and encrypted headers", async () => {
        const tenant = await repo.createTenant({ name: "TargetOptsTenant" });

        const target = await repo.createDeliveryTarget({
          tenantId: tenant.id,
          name: "opts",
          destinationUrl: "https://example.com/hook",
          timeoutMs: 5000,
          retryPolicyOverride: { maxAttempts: 3, baseDelayMs: 500 },
          headersCiphertext: fakeEnvelope,
        });

        const fetched = await repo.getDeliveryTarget(target.id);

        expect(fetched?.timeoutMs).toBe(5000);
        expect(fetched?.retryPolicyOverride).toEqual({ maxAttempts: 3, baseDelayMs: 500 });
        expect(fetched?.headersCiphertext).toEqual(fakeEnvelope);
      });

      it("updateDeliveryTarget can deactivate a target, removing it from the active list", async () => {
        const tenant = await repo.createTenant({ name: "DeactivateTenant" });

        const target = await repo.createDeliveryTarget({
          tenantId: tenant.id,
          name: "to-deactivate",
          destinationUrl: "https://example.com/hook",
        });

        const updated = await repo.updateDeliveryTarget(target.id, { active: false, name: "renamed" });

        expect(updated.active).toBe(false);
        expect(updated.name).toBe("renamed");
        const active = await repo.listActiveDeliveryTargets(tenant.id);

        expect(active.map((t) => t.id)).not.toContain(target.id);
      });

      it("updateCircuitBreakerSnapshot persists a snapshot readable via getDeliveryTarget", async () => {
        const tenant = await repo.createTenant({ name: "CbTenant" });

        const target = await repo.createDeliveryTarget({
          tenantId: tenant.id,
          name: "cb-target",
          destinationUrl: "https://example.com/hook",
        });

        await repo.updateCircuitBreakerSnapshot(target.id, CircuitBreakerState.Open);
        const fetched = await repo.getDeliveryTarget(target.id);

        expect(fetched?.circuitBreakerSnapshot?.state).toBe("open");
        expect(fetched?.circuitBreakerSnapshot?.updatedAt).toBeInstanceOf(Date);
      });

      it("lists delivery targets scoped to the tenant", async () => {
        const a = await repo.createTenant({ name: "TgtListA" });
        const b = await repo.createTenant({ name: "TgtListB" });

        const ta = await repo.createDeliveryTarget({
          tenantId: a.id,
          name: "a",
          destinationUrl: "https://a.example.com",
        });

        await repo.createDeliveryTarget({ tenantId: b.id, name: "b", destinationUrl: "https://b.example.com" });
        const list = await repo.listDeliveryTargets(a.id, { limit: 10 });

        expect(list.items.map((t) => t.id)).toEqual([ta.id]);
      });

      it("deleteDeliveryTarget removes the target", async () => {
        const { tenant, target } = await seed("DeleteTargetTenant");

        await repo.deleteDeliveryTarget(target.id);
        expect(await repo.getDeliveryTarget(target.id)).toBeNull();
        expect((await repo.listActiveDeliveryTargets(tenant.id)).map((t) => t.id)).not.toContain(target.id);
        expect((await repo.fetchPendingOutboxBatch(1000)).some((o) => o.targetId === target.id)).toBe(false);
      });

      it("rejects a cursor whose anchor row was deleted instead of silently truncating older rows", async () => {
        const tenant = await repo.createTenant({ name: "StaleCursorTenant" });

        await repo.createDeliveryTarget({
          tenantId: tenant.id,
          name: "oldest",
          destinationUrl: "https://a.example.com",
        });

        const anchor = await repo.createDeliveryTarget({
          tenantId: tenant.id,
          name: "anchor",
          destinationUrl: "https://b.example.com",
        });

        const page1 = await repo.listDeliveryTargets(tenant.id, { limit: 1 });

        expect(page1.items[0]!.id).toBe(anchor.id);
        expect(page1.nextCursor).not.toBeNull();

        await repo.deleteDeliveryTarget(anchor.id);

        // The next page's cursor names `anchor`, which no longer exists: an
        // empty result here would look identical to "no older rows", even
        // though `oldest` is still there and must not be silently dropped.
        await expect(repo.listDeliveryTargets(tenant.id, { limit: 1, cursor: page1.nextCursor! })).rejects.toThrow(
          /cursor/i,
        );
      });
    });

    describe("createEventWithOutbox — atomicity and idempotency", () => {
      it("creates one outbox record per active delivery target", async () => {
        const tenant = await repo.createTenant({ name: "OutboxTenant" });

        const source = await repo.createWebhookSource({
          tenantId: tenant.id,
          provider: "generic",
          name: "src",
          secretCiphertext: fakeEnvelope,
        });

        const t1 = await repo.createDeliveryTarget({
          tenantId: tenant.id,
          name: "t1",
          destinationUrl: "https://a.example.com",
        });

        const t2 = await repo.createDeliveryTarget({
          tenantId: tenant.id,
          name: "t2",
          destinationUrl: "https://b.example.com",
        });

        // inactive target should NOT get an outbox row
        const inactive = await repo.createDeliveryTarget({
          tenantId: tenant.id,
          name: "t3",
          destinationUrl: "https://c.example.com",
        });

        await repo.updateDeliveryTarget(inactive.id, { active: false });

        const result = await repo.createEventWithOutbox({
          ...eventInput(tenant.id, source.id, "idem-1", "deadbeef"),
          externalEventId: "ext-1",
        });

        expect(result).not.toBeNull();
        expect(result!.event.status).toBe("received");
        expect(result!.outboxRecords).toHaveLength(2);
        expect(result!.outboxRecords.every((o) => o.status === OutboxStatus.Pending)).toBe(true);

        expect(
          result!.outboxRecords.every(
            (o) => o.eventId === result!.event.id && o.attempts === 0 && o.publishedAt === null,
          ),
        ).toBe(true);

        expect(new Set(result!.outboxRecords.map((o) => o.targetId))).toEqual(new Set([t1.id, t2.id]));
      });

      it("creates an event with no outbox rows when the tenant has no active targets", async () => {
        const tenant = await repo.createTenant({ name: "NoTargetsTenant" });

        const source = await repo.createWebhookSource({
          tenantId: tenant.id,
          provider: "generic",
          name: "s",
          secretCiphertext: fakeEnvelope,
        });

        const result = await repo.createEventWithOutbox(eventInput(tenant.id, source.id, key("no-targets")));

        expect(result).not.toBeNull();
        expect(result!.outboxRecords).toEqual([]);
      });

      it("persists the event exactly as given (envelope, metadata, hash)", async () => {
        const { event } = await seed("RoundTripTenant");
        const fetched = await repo.getEvent(event.id);

        expect(fetched).not.toBeNull();
        expect(fetched!.payloadCiphertext).toEqual(fakeEnvelope);

        expect(fetched!.payloadMetadata).toEqual({
          contentType: "application/json",
          sizeBytes: 42,
          headerNames: ["content-type"],
        });

        expect(fetched!.payloadHash).toBe("h");
        expect(fetched!.externalEventId).toBeNull();
        expect(fetched!.receivedAt).toBeInstanceOf(Date);
        expect(await repo.getEvent("missing-event")).toBeNull();
      });

      it("returns null (not a throw) on a duplicate idempotency key for the same tenant", async () => {
        const tenant = await repo.createTenant({ name: "DupTenant" });

        const source = await repo.createWebhookSource({
          tenantId: tenant.id,
          provider: "generic",
          name: "src",
          secretCiphertext: fakeEnvelope,
        });

        await repo.createDeliveryTarget({ tenantId: tenant.id, name: "t", destinationUrl: "https://example.com" });

        const first = await repo.createEventWithOutbox(eventInput(tenant.id, source.id, "idem-dup", "hash1"));

        expect(first).not.toBeNull();

        const second = await repo.createEventWithOutbox(eventInput(tenant.id, source.id, "idem-dup", "hash2"));

        expect(second).toBeNull();

        // exactly one event persisted, matching the FIRST payload, not the second
        const fetched = await repo.getEventByIdempotencyKey(tenant.id, "idem-dup");

        expect(fetched?.payloadHash).toBe("hash1");
        const events = await repo.listEvents(tenant.id, { limit: 10 });

        expect(events.items).toHaveLength(1);
        // and the rejected duplicate left no orphaned outbox rows behind
        const pending = await repo.fetchPendingOutboxBatch(1000);

        expect(pending.filter((o) => o.eventId === first!.event.id)).toHaveLength(1);
      });

      it("concurrent duplicates yield exactly one persisted event (durable backstop)", async () => {
        const tenant = await repo.createTenant({ name: "ConcurrentDupTenant" });

        const source = await repo.createWebhookSource({
          tenantId: tenant.id,
          provider: "generic",
          name: "s",
          secretCiphertext: fakeEnvelope,
        });

        await repo.createDeliveryTarget({ tenantId: tenant.id, name: "t", destinationUrl: "https://example.com" });

        const results = await Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            repo.createEventWithOutbox(eventInput(tenant.id, source.id, "race-key", `h${i}`)),
          ),
        );

        const winners = results.filter((r) => r !== null);

        expect(winners).toHaveLength(1);
        const events = await repo.listEvents(tenant.id, { limit: 10 });

        expect(events.items).toHaveLength(1);
        const pending = await repo.fetchPendingOutboxBatch(1000);

        expect(pending.filter((o) => o.eventId === winners[0]!.event.id)).toHaveLength(1);
      });

      it("allows the same idempotency key across different tenants", async () => {
        const tenantA = await repo.createTenant({ name: "TenantA" });
        const tenantB = await repo.createTenant({ name: "TenantB" });

        const sourceA = await repo.createWebhookSource({
          tenantId: tenantA.id,
          provider: "generic",
          name: "s",
          secretCiphertext: fakeEnvelope,
        });

        const sourceB = await repo.createWebhookSource({
          tenantId: tenantB.id,
          provider: "generic",
          name: "s",
          secretCiphertext: fakeEnvelope,
        });

        const a = await repo.createEventWithOutbox(eventInput(tenantA.id, sourceA.id, "shared-key"));
        const b = await repo.createEventWithOutbox(eventInput(tenantB.id, sourceB.id, "shared-key"));

        expect(a).not.toBeNull();
        expect(b).not.toBeNull();
        expect((await repo.getEventByIdempotencyKey(tenantA.id, "shared-key"))?.id).toBe(a!.event.id);
        expect((await repo.getEventByIdempotencyKey(tenantB.id, "shared-key"))?.id).toBe(b!.event.id);
      });
    });

    describe("events", () => {
      it("updateEventStatus walks the processing state machine", async () => {
        const { event } = await seed("StatusTenant");

        for (const status of ["queued", "delivering", "failed", "delivering", "delivered"] as const) {
          await repo.updateEventStatus(event.id, status);
          expect((await repo.getEvent(event.id))?.status).toBe(status);
        }

        await repo.updateEventStatus(event.id, EventProcessingStatus.DeadLettered);
        expect((await repo.getEvent(event.id))?.status).toBe("dead_lettered");
      });

      it("lists events scoped to the tenant with cursor pagination", async () => {
        const { tenant, source } = await seed("EventListTenant");

        await seed("EventListOtherTenant");

        for (let i = 0; i < 4; i++) {
          await repo.createEventWithOutbox(eventInput(tenant.id, source.id, key("list")));
        }

        const page1 = await repo.listEvents(tenant.id, { limit: 3 });

        expect(page1.items).toHaveLength(3);
        expect(page1.items.every((e) => e.tenantId === tenant.id)).toBe(true);
        const page2 = await repo.listEvents(tenant.id, { limit: 3, cursor: page1.nextCursor! });

        expect(page2.items).toHaveLength(2);
        expect(page2.nextCursor).toBeNull();
        const ids = [...page1.items, ...page2.items].map((e) => e.id);

        expect(new Set(ids).size).toBe(5);
      });
    });

    describe("outbox publisher flow", () => {
      it("fetchPendingOutboxBatch / markOutboxPublished / markOutboxFailed transitions", async () => {
        const { event, target, outbox } = await seed("PublisherTenant");
        const outboxId = outbox[0]!.id;

        const batch = await repo.fetchPendingOutboxBatch(1000);

        expect(batch.some((o) => o.id === outboxId)).toBe(true);

        for (let i = 1; i < batch.length; i++) {
          expect(batch[i]!.createdAt.getTime()).toBeGreaterThanOrEqual(batch[i - 1]!.createdAt.getTime());
        }

        await repo.markOutboxPublished(outboxId);
        const afterPublish = await repo.fetchPendingOutboxBatch(1000);

        expect(afterPublish.some((o) => o.id === outboxId)).toBe(false);

        const replay = await repo.createReplayOutboxRecord(event.id, target.id, DeliveryOrigin.Replay);

        expect(replay.origin).toBe("replay");
        expect(replay.status).toBe("pending");
        expect(replay.eventId).toBe(event.id);
        expect((await repo.fetchPendingOutboxBatch(1000)).some((o) => o.id === replay.id)).toBe(true);

        await repo.markOutboxFailed(replay.id, "downstream unreachable");
        expect((await repo.fetchPendingOutboxBatch(1000)).some((o) => o.id === replay.id)).toBe(false);
      });

      it("fetchPendingOutboxBatch honors the limit", async () => {
        await seed("LimitTenantA");
        await seed("LimitTenantB");
        expect((await repo.fetchPendingOutboxBatch(1)).length).toBe(1);
      });

      it("fetchPendingOutboxBatch claims a row so a concurrent poller doesn't also get it", async () => {
        const { outbox } = await seed("ClaimTenant");
        const outboxId = outbox[0]!.id;

        const first = await repo.fetchPendingOutboxBatch(1000);

        expect(first.some((o) => o.id === outboxId)).toBe(true);

        // A second poller racing right behind the first must not see the
        // same row again — it's already claimed (ADR-009 double-publish fix).
        const second = await repo.fetchPendingOutboxBatch(1000);

        expect(second.some((o) => o.id === outboxId)).toBe(false);
      });

      it("releaseOutboxClaim makes a claimed row immediately eligible again", async () => {
        const { outbox } = await seed("ReleaseClaimTenant");
        const outboxId = outbox[0]!.id;

        await repo.fetchPendingOutboxBatch(1000);
        expect((await repo.fetchPendingOutboxBatch(1000)).some((o) => o.id === outboxId)).toBe(false);

        await repo.releaseOutboxClaim(outboxId);
        expect((await repo.fetchPendingOutboxBatch(1000)).some((o) => o.id === outboxId)).toBe(true);
      });
    });

    describe("facts in creation order", () => {
      const inOrder = (rows: Array<{ createdAt: Date; id: string }>) =>
        rows.every(
          (r, i) =>
            i === 0 ||
            rows[i - 1]!.createdAt.getTime() < r.createdAt.getTime() ||
            (rows[i - 1]!.createdAt.getTime() === r.createdAt.getTime() && rows[i - 1]!.id < r.id),
        );

      it("pages events and attempts by (createdAt, id) up to `until`, with the event's scope", async () => {
        const { tenant, source, target, event, outbox } = await seed("FactsTenant");
        const second = await repo.createEventWithOutbox(eventInput(tenant.id, source.id, key("fact")));
        const attempt = { tenantId: tenant.id, eventId: event.id, targetId: target.id, isReplay: false, latencyMs: 1 };

        await repo.createDeliveryAttempt({
          ...attempt,
          attemptNumber: 1,
          httpStatus: null,
          outcome: DeliveryOutcome.Timeout,
          errorCategory: "timeout",
          outboxRecordId: outbox[0]!.id,
          requestBytes: 42,
        });

        await repo.createDeliveryAttempt({
          ...attempt,
          attemptNumber: 2,
          httpStatus: 200,
          outcome: DeliveryOutcome.Success,
          errorCategory: null,
          outboxRecordId: outbox[0]!.id,
          requestBytes: 42,
        });

        const until = new Date(Date.now() + 60_000);
        const all = { after: null, until, limit: 100_000 };
        const everyEvent = await repo.listEventFacts(all);
        const events = everyEvent.filter((f) => f.organizationId === tenant.id);

        expect(inOrder(everyEvent)).toBe(true);
        expect(events.map((f) => f.id).sort()).toEqual([event.id, second!.event.id].sort());

        expect(events.find((f) => f.id === event.id)).toMatchObject({
          sourceId: source.id,
          projectId: null,
          environmentId: null,
          payloadBytes: 42,
        });

        const [first, last] = events;
        const afterFirst = await repo.listEventFacts({ ...all, after: { createdAt: first!.createdAt, id: first!.id } });

        expect(afterFirst.filter((f) => f.organizationId === tenant.id).map((f) => f.id)).toEqual([last!.id]);

        const beforeAny = await repo.listEventFacts({ ...all, until: new Date(first!.createdAt.getTime() - 1) });

        expect(beforeAny.some((f) => f.organizationId === tenant.id)).toBe(false);

        const everyAttempt = await repo.listAttemptFacts(all);
        const attempts = everyAttempt.filter((f) => f.organizationId === tenant.id);

        expect(inOrder(everyAttempt)).toBe(true);

        expect(
          attempts.map((f) => [f.attemptNumber, f.httpStatus, f.outcome]).sort((a, b) => Number(a[0]) - Number(b[0])),
        ).toEqual([
          [1, null, "timeout"],
          [2, 200, "success"],
        ]);

        expect(attempts[0]).toMatchObject({
          eventId: event.id,
          targetId: target.id,
          sourceId: source.id,
          outboxRecordId: outbox[0]!.id,
          requestBytes: 42,
        });
      });
    });

    describe("delivery attempts, DLQ, and replay audit trail", () => {
      it("records delivery attempts and counts them per event/target", async () => {
        const { tenant, event, target } = await seed("AttemptTenant");
        const eventId = event.id;

        await repo.createDeliveryAttempt({
          tenantId: tenant.id,
          eventId,
          targetId: target.id,
          attemptNumber: 1,
          httpStatus: 500,
          outcome: DeliveryOutcome.RetryableFailure,
          latencyMs: 120,
          errorCategory: "http_5xx",
          isReplay: false,
          outboxRecordId: "outbox-contract",
          requestBytes: 64,
        });

        const second = await repo.createDeliveryAttempt({
          tenantId: tenant.id,
          eventId,
          targetId: target.id,
          attemptNumber: 2,
          httpStatus: 200,
          outcome: DeliveryOutcome.Success,
          latencyMs: 80,
          errorCategory: null,
          isReplay: false,
          outboxRecordId: "outbox-contract",
          requestBytes: 64,
        });

        expect(second).toMatchObject({ httpStatus: 200, outcome: "success", errorCategory: null, isReplay: false });

        expect(await repo.countDeliveryAttempts(eventId, target.id)).toBe(2);
        expect(await repo.countDeliveryAttempts(eventId, "other-target")).toBe(0);
        const attempts = await repo.listDeliveryAttempts(eventId, { limit: 10 });

        expect(attempts.items).toHaveLength(2);
        expect(attempts.items[0]!.attemptNumber).toBe(2); // most recent first

        const firstPage = await repo.listDeliveryAttempts(eventId, { limit: 1 });
        const secondPage = await repo.listDeliveryAttempts(eventId, { limit: 1, cursor: firstPage.nextCursor! });

        expect(secondPage.items[0]!.attemptNumber).toBe(1);
        expect(secondPage.nextCursor).toBeNull();
      });

      it("persists the consumer response capture on failed attempts and nulls it otherwise", async () => {
        const { tenant, event, target } = await seed("CaptureTenant");
        const body = "x".repeat(4000);

        const failed = await repo.createDeliveryAttempt({
          tenantId: tenant.id,
          eventId: event.id,
          targetId: target.id,
          attemptNumber: 1,
          httpStatus: 503,
          outcome: DeliveryOutcome.RetryableFailure,
          latencyMs: 42,
          errorCategory: "http_5xx",
          errorCode: "HTTP_503",
          responseHeaders: { "content-type": "application/json", "set-cookie": "[REDACTED]" },
          responseBody: body,
          isReplay: false,
          outboxRecordId: "outbox-contract",
          requestBytes: 64,
        });

        expect(failed).toMatchObject({
          tenantId: tenant.id,
          errorCode: "HTTP_503",
          responseHeaders: { "content-type": "application/json", "set-cookie": "[REDACTED]" },
        });

        expect(failed.responseBody).toBe(body);

        const ok = await repo.createDeliveryAttempt({
          tenantId: tenant.id,
          eventId: event.id,
          targetId: target.id,
          attemptNumber: 2,
          httpStatus: 200,
          outcome: DeliveryOutcome.Success,
          latencyMs: 10,
          errorCategory: null,
          isReplay: false,
          outboxRecordId: "outbox-contract",
          requestBytes: 64,
        });

        expect(ok).toMatchObject({ errorCode: null, responseHeaders: null, responseBody: null });

        const listed = await repo.listDeliveryAttempts(event.id, { limit: 10 });
        const fromList = listed.items.find((a) => a.id === failed.id)!;

        expect(fromList.responseHeaders).toEqual({ "content-type": "application/json", "set-cookie": "[REDACTED]" });
        expect(fromList.responseBody).toHaveLength(4000);
      });

      it("lists a tenant's delivery log newest first, filtered, paginated, and never across tenants", async () => {
        const mine = await seed("LogTenant");
        const other = await seed("LogOtherTenant");

        const attempt = (s: typeof mine, n: number, outcome: "success" | "retryable_failure", status: number) =>
          repo.createDeliveryAttempt({
            tenantId: s.tenant.id,
            eventId: s.event.id,
            targetId: s.target.id,
            attemptNumber: n,
            httpStatus: status,
            outcome,
            latencyMs: 5,
            errorCategory: outcome === DeliveryOutcome.Success ? null : "http_5xx",
            errorCode: outcome === DeliveryOutcome.Success ? null : `HTTP_${status}`,
            responseBody: outcome === DeliveryOutcome.Success ? null : "nope",
            isReplay: false,
            outboxRecordId: "outbox-contract",
            requestBytes: 64,
          });

        const first = await attempt(mine, 1, DeliveryOutcome.RetryableFailure, 503);
        const second = await attempt(mine, 2, DeliveryOutcome.Success, 200);

        await attempt(other, 1, DeliveryOutcome.RetryableFailure, 500);

        const all = await repo.listTenantDeliveryAttempts(mine.tenant.id, { limit: 10 });

        expect(all.items.map((a) => a.id)).toEqual([second.id, first.id]);
        const failures = await repo.listTenantDeliveryAttempts(mine.tenant.id, { limit: 10 }, { result: "failures" });

        expect(failures.items.map((a) => a.id)).toEqual([first.id]);
        expect(failures.items[0]!.responseBody).toBe("nope");

        const byOutcome = await repo.listTenantDeliveryAttempts(
          mine.tenant.id,
          { limit: 10 },
          { outcome: DeliveryOutcome.Success },
        );

        expect(byOutcome.items.map((a) => a.id)).toEqual([second.id]);
        const noTargets = await repo.listTenantDeliveryAttempts(mine.tenant.id, { limit: 10 }, { targetIds: [] });

        expect(noTargets.items).toHaveLength(0);

        const byTarget = await repo.listTenantDeliveryAttempts(
          mine.tenant.id,
          { limit: 10 },
          { targetId: other.target.id },
        );

        expect(byTarget.items).toHaveLength(0);

        const page1 = await repo.listTenantDeliveryAttempts(mine.tenant.id, { limit: 1 });

        expect(page1.nextCursor).not.toBeNull();
        const page2 = await repo.listTenantDeliveryAttempts(mine.tenant.id, { limit: 1, cursor: page1.nextCursor! });

        expect([page1.items[0]!.id, page2.items[0]!.id]).toEqual([second.id, first.id]);
        expect(page2.nextCursor).toBeNull();
      });

      it("creates and lists dead-letter events scoped by tenant", async () => {
        const { tenant, event, target } = await seed("DlqTenant");
        const other = await seed("DlqOtherTenant");

        const dlq = await repo.createDeadLetterEvent({
          tenantId: tenant.id,
          eventId: event.id,
          targetId: target.id,
          reason: "retries exhausted",
          attemptCount: 8,
          lastErrorCategory: "http_5xx",
          lastAttemptId: null,
        });

        const fetched = await repo.getDeadLetterEvent(dlq.id);

        expect(fetched).toMatchObject({
          reason: "retries exhausted",
          attemptCount: 8,
          lastErrorCategory: "http_5xx",
          lastAttemptId: null,
        });

        expect(await repo.getDeadLetterEvent("missing-dlq")).toBeNull();

        const list = await repo.listDeadLetterEvents(tenant.id, { limit: 10 });

        expect(list.items.map((d) => d.id)).toContain(dlq.id);
        const otherList = await repo.listDeadLetterEvents(other.tenant.id, { limit: 10 });

        expect(otherList.items.map((d) => d.id)).not.toContain(dlq.id);
      });

      it("recordReplay writes an auditable, non-destructive replay entry", async () => {
        const { tenant, event, target } = await seed("ReplayTenant");

        await repo.createDeliveryAttempt({
          tenantId: tenant.id,
          eventId: event.id,
          targetId: target.id,
          attemptNumber: 1,
          httpStatus: 400,
          outcome: DeliveryOutcome.PermanentFailure,
          latencyMs: 30,
          errorCategory: "http_4xx",
          isReplay: false,
          outboxRecordId: "outbox-contract",
          requestBytes: 64,
        });

        const newOutbox = await repo.createReplayOutboxRecord(event.id, target.id, DeliveryOrigin.DlqReplay);

        expect(newOutbox.origin).toBe("dlq-replay");
        const pending = await repo.fetchPendingOutboxBatch(1000);

        expect(pending.find((o) => o.id === newOutbox.id)?.origin).toBe("dlq-replay");

        const replay = await repo.recordReplay({
          originalEventId: event.id,
          targetId: target.id,
          initiatedBy: "operator@example.com",
          createdOutboxRecordId: newOutbox.id,
        });

        expect(replay).toMatchObject({
          originalEventId: event.id,
          targetId: target.id,
          initiatedBy: "operator@example.com",
          createdOutboxRecordId: newOutbox.id,
        });

        expect(replay.createdAt).toBeInstanceOf(Date);

        // original event identity and delivery-attempt history are untouched by the replay itself
        expect((await repo.getEvent(event.id))?.id).toBe(event.id);
        const attemptsAfter = await repo.listDeliveryAttempts(event.id, { limit: 10 });

        expect(attemptsAfter.items).toHaveLength(1);
        expect(attemptsAfter.items[0]!.outcome).toBe("permanent_failure");
      });
    });

    describe("fast-path settlement", () => {
      async function withRows(name: string) {
        const t = await seed(name);

        return t;
      }

      it("marks the outbox rows published and the event queued in one step", async () => {
        const t = await withRows("settle-a");

        expect((await repo.getEvent(t.event.id))?.status).toBe("received");

        await repo.markPublishedAndQueued(
          t.event.id,
          t.outbox.map((o) => o.id),
          true,
        );

        expect((await repo.getEvent(t.event.id))?.status).toBe("queued");
        // The rows are no longer pending for the recovery poll (a fresh claim finds none of them).
        const pending = await repo.fetchPendingOutboxBatch(1000);

        expect(pending.map((p) => p.id)).not.toContain(t.outbox[0]!.id);
      });

      it("leaves the event alone when told to, and leaves the rows of a failed enqueue pending", async () => {
        const t = await withRows("settle-b");

        await repo.markPublishedAndQueued(t.event.id, [], false);
        expect((await repo.getEvent(t.event.id))?.status).toBe("received");
        const pending = await repo.fetchPendingOutboxBatch(1000);

        expect(pending.map((p) => p.id)).toContain(t.outbox[0]!.id);
      });

      it("never takes an event back to queued once a worker has moved it on", async () => {
        const t = await withRows("settle-c");

        await repo.updateEventStatus(t.event.id, EventProcessingStatus.Delivered);

        await repo.markPublishedAndQueued(
          t.event.id,
          t.outbox.map((o) => o.id),
          true,
        );

        expect((await repo.getEvent(t.event.id))?.status).toBe("delivered");
      });

      it("ignores outbox ids that belong to another event", async () => {
        const a = await withRows("settle-d1");
        const b = await withRows("settle-d2");

        await repo.markPublishedAndQueued(
          a.event.id,
          b.outbox.map((o) => o.id),
          false,
        );

        const pending = await repo.fetchPendingOutboxBatch(1000);

        expect(pending.map((p) => p.id)).toContain(b.outbox[0]!.id);
      });
    });

    describe("retention purge", () => {
      async function finished(tenantId: string, sourceId: string, status: "delivered" | "dead_lettered" | "queued") {
        const created = await repo.createEventWithOutbox(eventInput(tenantId, sourceId, key("ret")));

        if (!created) throw new Error("unexpected duplicate");

        if (status !== EventProcessingStatus.Queued) await repo.updateEventStatus(created.event.id, status);

        return created;
      }

      it("deletes finished events older than the cutoff with their children, and nothing else", async () => {
        const a = await seed("retention-a");
        const b = await seed("retention-b");
        // a: one delivered (with an attempt), one dead-lettered (with a dead letter), one still queued.
        const delivered = await finished(a.tenant.id, a.source.id, EventProcessingStatus.Delivered);

        await repo.createDeliveryAttempt({
          tenantId: a.tenant.id,
          eventId: delivered.event.id,
          targetId: a.target.id,
          attemptNumber: 1,
          httpStatus: 200,
          outcome: DeliveryOutcome.Success,
          latencyMs: 5,
          errorCategory: null,
          isReplay: false,
          outboxRecordId: "outbox-contract",
          requestBytes: 64,
        });

        const dead = await finished(a.tenant.id, a.source.id, EventProcessingStatus.DeadLettered);

        await repo.createDeadLetterEvent({
          tenantId: a.tenant.id,
          eventId: dead.event.id,
          targetId: a.target.id,
          reason: "gone",
          attemptCount: 1,
          lastErrorCategory: "http_5xx",
          lastAttemptId: null,
        });

        const inFlight = await finished(a.tenant.id, a.source.id, EventProcessingStatus.Queued);
        const otherTenant = await finished(b.tenant.id, b.source.id, EventProcessingStatus.Delivered);

        // A cutoff in the past removes nothing.
        expect(await repo.purgeEvents(a.tenant.id, new Date(Date.now() - MS_PER_HOUR), 100)).toBe(0);

        // A cutoff in the future removes the finished events of that tenant only (the seed event is still received).
        const future = new Date(Date.now() + MS_PER_HOUR);

        expect(await repo.purgeEvents(a.tenant.id, future, 100)).toBe(2);
        expect(await repo.getEvent(delivered.event.id)).toBeNull();
        expect(await repo.getEvent(dead.event.id)).toBeNull();
        expect((await repo.listDeliveryAttempts(delivered.event.id, { limit: 10 })).items).toHaveLength(0);
        expect((await repo.listDeadLetterEvents(a.tenant.id, { limit: 10 })).items).toHaveLength(0);
        expect(await repo.getEvent(inFlight.event.id)).not.toBeNull();
        expect(await repo.getEvent(a.event.id)).not.toBeNull();
        expect(await repo.getEvent(otherTenant.event.id)).not.toBeNull();
        expect(await repo.purgeEvents(a.tenant.id, future, 100)).toBe(0);
      });

      it("deletes in batches no larger than the limit", async () => {
        const t = await seed("retention-batches");

        for (let i = 0; i < 5; i++) await finished(t.tenant.id, t.source.id, EventProcessingStatus.Delivered);

        const future = new Date(Date.now() + MS_PER_HOUR);

        expect(await repo.purgeEvents(t.tenant.id, future, 2)).toBe(2);
        expect(await repo.purgeEvents(t.tenant.id, future, 2)).toBe(2);
        expect(await repo.purgeEvents(t.tenant.id, future, 2)).toBe(1);
        expect(await repo.purgeEvents(t.tenant.id, future, 2)).toBe(0);
      });
    });
  });
}
