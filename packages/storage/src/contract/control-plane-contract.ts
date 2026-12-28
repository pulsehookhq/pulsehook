import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ControlPlaneRepository,
  type EncryptionEnvelope,
  type StorageRepository,
  TenantStatus,
  EventProcessingStatus,
  MS_PER_MINUTE,
  AuditActorType,
  EnvironmentType,
} from "@pulsehook/core";

/**
 * Behavioural contract for the control-plane port (ADR-018), run against
 * real PostgreSQL and MongoDB like the data-plane contract. It also covers
 * the data-plane behaviour the control plane depends on: environment-scoped
 * fan-out, and events and attempts recorded as facts.
 */
export function runControlPlaneContract(
  name: string,
  setup: () => Promise<{ repo: StorageRepository; cp: ControlPlaneRepository; teardown: () => Promise<void> }>,
): void {
  describe(`ControlPlaneRepository contract: ${name}`, () => {
    let repo: StorageRepository;
    let cp: ControlPlaneRepository;
    let teardown: () => Promise<void> = async () => undefined;
    let uniq = 0;
    const u = (p: string) => `${p}-${Date.now().toString(36)}-${++uniq}`;
    const slug = (p: string) => u(p).toLowerCase();

    const envelope: EncryptionEnvelope = {
      version: 1,
      algorithm: "AES-256-GCM",
      keyId: "k",
      iv: Buffer.alloc(12, 1).toString("base64"),
      ciphertext: Buffer.from("c").toString("base64"),
      authTag: Buffer.alloc(16, 2).toString("base64"),
    };

    const conflict = { code: "CONFLICT" };
    const minutes = (n: number) => new Date(Date.now() + n * MS_PER_MINUTE);

    beforeAll(async () => {
      ({ repo, cp, teardown } = await setup());
    }, 180_000);

    afterAll(async () => {
      await teardown();
    });

    async function org(name = "Org") {
      return repo.createTenant({ name, slug: slug("org") });
    }

    describe("organizations", () => {
      it("stores a unique slug, finds by it, and rejects duplicates with CONFLICT", async () => {
        const s = slug("acme");
        const created = await repo.createTenant({ name: "Acme", slug: s });

        expect(created.slug).toBe(s);
        expect((await cp.getOrganizationBySlug(s))?.id).toBe(created.id);
        await expect(repo.createTenant({ name: "Other", slug: s })).rejects.toMatchObject(conflict);
        expect(await cp.getOrganizationBySlug("no-such-org")).toBeNull();
      });

      it("allows several organizations without a slug (pre-control-plane rows)", async () => {
        const a = await repo.createTenant({ name: "legacy-a" });
        const b = await repo.createTenant({ name: "legacy-b" });

        expect(a.slug).toBeNull();
        expect(b.slug).toBeNull();
      });

      it("records a status reason, supports the deleted status, and counts by status", async () => {
        const o = await org();
        const updated = await repo.updateTenant(o.id, { status: TenantStatus.Deleted, statusReason: "owner request" });

        expect(updated).toMatchObject({ status: "deleted", statusReason: "owner request" });
        const counts = await cp.countOrganizationsByStatus();

        expect(counts.deleted).toBeGreaterThanOrEqual(1);
        const listed = await cp.listOrganizationsByIds([o.id, "missing"]);

        expect(listed.map((t) => t.id)).toEqual([o.id]);
      });
    });

    describe("projects and environments", () => {
      it("scopes slugs per organization / project and deletes environments with their project", async () => {
        const a = await org();
        const b = await org();
        const pa = await cp.createProject({ organizationId: a.id, name: "Payments", slug: "payments" });

        await cp.createProject({ organizationId: b.id, name: "Payments", slug: "payments" });

        await expect(cp.createProject({ organizationId: a.id, name: "Dup", slug: "payments" })).rejects.toMatchObject(
          conflict,
        );

        expect((await cp.getProjectBySlug(a.id, "payments"))?.id).toBe(pa.id);

        const prod = await cp.createEnvironment({
          organizationId: a.id,
          projectId: pa.id,
          name: "Production",
          slug: "production",
          type: EnvironmentType.Production,
        });

        await cp.createEnvironment({
          organizationId: a.id,
          projectId: pa.id,
          name: "Staging",
          slug: "staging",
          type: EnvironmentType.Staging,
        });

        await expect(
          cp.createEnvironment({
            organizationId: a.id,
            projectId: pa.id,
            name: "P2",
            slug: "production",
            type: EnvironmentType.Production,
          }),
        ).rejects.toMatchObject(conflict);

        expect((await cp.listEnvironments(a.id, pa.id)).map((e) => e.slug)).toEqual(["production", "staging"]);
        expect(await cp.countEnvironments(a.id)).toBe(2);
        expect((await cp.updateEnvironment(prod.id, { name: "Prod" })).name).toBe("Prod");
        expect(await cp.countProjects(a.id)).toBe(1);

        await cp.deleteProject(pa.id);
        expect(await cp.getProject(pa.id)).toBeNull();
        expect(await cp.getEnvironment(prod.id)).toBeNull();
        expect(await cp.countEnvironments(a.id)).toBe(0);
      });
    });

    describe("API keys", () => {
      it("finds keys by prefix, revokes once, and tracks last use", async () => {
        const o = await org();

        const key = await cp.createApiKey({
          organizationId: o.id,
          projectId: null,
          name: "ci",
          keyPrefix: u("pfx"),
          keyHash: "a".repeat(64),
          scopes: ["events:read"],
          createdByUserId: null,
          expiresAt: null,
        });

        expect(await cp.getApiKeyByPrefix(key.keyPrefix)).toMatchObject({ id: key.id, scopes: ["events:read"] });
        await cp.touchApiKey(key.id, new Date());
        expect((await cp.getApiKey(key.id))?.lastUsedAt).toBeInstanceOf(Date);
        expect(await cp.revokeApiKey(key.id, new Date())).toBe(true);
        expect(await cp.revokeApiKey(key.id, new Date())).toBe(false);
        expect((await cp.getApiKey(key.id))?.revokedAt).toBeInstanceOf(Date);
        expect((await cp.listApiKeys(o.id, { limit: 10 })).items).toHaveLength(1);
      });
    });

    describe("audit logs", () => {
      it("stores and filters audit entries per organization and action", async () => {
        const o = await org();

        await cp.createAuditLog({
          organizationId: o.id,
          actorType: AuditActorType.User,
          actorId: "u1",
          actorLabel: "ada@example.com",
          action: "api_key.created",
          resourceType: "api_key",
          resourceId: "k1",
          ipAddress: "10.0.0.1",
          requestId: "req-1",
          metadata: { name: "ci" },
        });

        await cp.createAuditLog({
          organizationId: o.id,
          actorType: AuditActorType.System,
          actorId: null,
          actorLabel: "system",
          action: "report.changed",
          resourceType: "report",
          resourceId: null,
          ipAddress: null,
          requestId: null,
          metadata: null,
        });

        expect((await cp.listAuditLogs({ organizationId: o.id }, { limit: 10 })).items).toHaveLength(2);
        const keys = await cp.listAuditLogs({ organizationId: o.id, actions: ["api_key.created"] }, { limit: 10 });

        expect(keys.items).toEqual([
          expect.objectContaining({ actorLabel: "ada@example.com", metadata: { name: "ci" } }),
        ]);
      });
    });

    describe("data-plane behaviour the control plane relies on", () => {
      it("fans an event out only to the active targets of its own environment", async () => {
        const o = await org();

        const source = await repo.createWebhookSource({
          tenantId: o.id,
          projectId: "proj",
          environmentId: "env-prod",
          provider: "generic",
          name: "s",
          secretCiphertext: envelope,
        });

        const prodTarget = await repo.createDeliveryTarget({
          tenantId: o.id,
          projectId: "proj",
          environmentId: "env-prod",
          name: "prod",
          destinationUrl: "https://prod.example.com",
          rateLimitPerSec: 2.5,
        });

        await repo.createDeliveryTarget({
          tenantId: o.id,
          environmentId: "env-staging",
          name: "stg",
          destinationUrl: "https://stg.example.com",
        });

        await repo.createDeliveryTarget({
          tenantId: o.id,
          name: "unscoped",
          destinationUrl: "https://all.example.com",
        });

        expect(prodTarget.rateLimitPerSec).toBe(2.5);

        const created = await repo.createEventWithOutbox({
          tenantId: o.id,
          projectId: "proj",
          environmentId: "env-prod",
          webhookSourceId: source.id,
          provider: "generic",
          eventType: "t",
          externalEventId: null,
          idempotencyKey: u("idem"),
          payloadCiphertext: envelope,
          payloadMetadata: { contentType: "application/json", sizeBytes: 10, headerNames: [] },
          payloadHash: "h",
        });

        expect(created!.outboxRecords.map((r) => r.targetId)).toEqual([prodTarget.id]);
        expect(created!.event).toMatchObject({ projectId: "proj", environmentId: "env-prod" });

        expect(await repo.countDeliveryTargets(o.id)).toBe(3);
        expect(await repo.countDeliveryTargets(o.id, { environmentId: "env-prod" })).toBe(1);
        expect(await repo.countDeliveryTargets(o.id, { environmentId: null })).toBe(1);

        expect(
          (await repo.listWebhookSources(o.id, { limit: 10 }, { environmentId: "env-staging" })).items,
        ).toHaveLength(0);

        expect((await repo.listEvents(o.id, { limit: 10 }, { environmentId: "env-prod" })).items).toHaveLength(1);

        expect(
          (await repo.listEvents(o.id, { limit: 10 }, { status: EventProcessingStatus.Delivered })).items,
        ).toHaveLength(0);

        expect(await repo.countEventsByStatus(o.id, minutes(-5))).toEqual({ received: 1 });
      });

      it("stores a duplicate event once, so it is one fact", async () => {
        const o = await org();

        const source = await repo.createWebhookSource({
          tenantId: o.id,
          provider: "generic",
          name: "s",
          secretCiphertext: envelope,
        });

        const input = {
          tenantId: o.id,
          webhookSourceId: source.id,
          provider: "generic",
          eventType: "t",
          externalEventId: null,
          idempotencyKey: u("dup"),
          payloadCiphertext: envelope,
          payloadMetadata: { contentType: null, sizeBytes: 1, headerNames: [] },
          payloadHash: "h",
        };

        expect(await repo.createEventWithOutbox(input)).not.toBeNull();
        expect(await repo.createEventWithOutbox(input)).toBeNull();

        const facts = await repo.listEventFacts({ after: null, until: minutes(5), limit: 10_000 });

        expect(facts.filter((f) => f.organizationId === o.id)).toHaveLength(1);
      });

      it("records each attempt with its chain and size, a redelivered job's too", async () => {
        const o = await org();

        const source = await repo.createWebhookSource({
          tenantId: o.id,
          provider: "generic",
          name: "s",
          secretCiphertext: envelope,
        });

        const target = await repo.createDeliveryTarget({
          tenantId: o.id,
          name: "t",
          destinationUrl: "https://t.example.com",
        });

        const created = await repo.createEventWithOutbox({
          tenantId: o.id,
          webhookSourceId: source.id,
          provider: "generic",
          eventType: "t",
          externalEventId: null,
          idempotencyKey: u("att"),
          payloadCiphertext: envelope,
          payloadMetadata: { contentType: null, sizeBytes: 1, headerNames: [] },
          payloadHash: "h",
        });

        const attempt = (n: number) => ({
          tenantId: o.id,
          eventId: created!.event.id,
          targetId: target.id,
          attemptNumber: n,
          httpStatus: 200,
          outcome: "success" as const,
          latencyMs: 5,
          errorCategory: null,
          isReplay: false,
          outboxRecordId: "ob",
          requestBytes: 7,
        });

        await repo.createDeliveryAttempt(attempt(1));
        await repo.createDeliveryAttempt(attempt(1)); // a redelivered job re-runs attempt 1
        await repo.createDeliveryAttempt(attempt(2));
        expect(await repo.countDeliveryAttempts(created!.event.id, target.id)).toBe(3);

        const facts = (await repo.listAttemptFacts({ after: null, until: minutes(5), limit: 10_000 })).filter(
          (f) => f.organizationId === o.id,
        );

        // The same (chain, number) twice: whoever derives from facts keys on that pair, so it counts once.
        expect(facts.map((f) => [f.outboxRecordId, f.attemptNumber, f.requestBytes])).toEqual([
          ["ob", 1, 7],
          ["ob", 1, 7],
          ["ob", 2, 7],
        ]);

        await repo.createDeadLetterEvent({
          tenantId: o.id,
          eventId: created!.event.id,
          targetId: target.id,
          reason: "retries_exhausted",
          attemptCount: 2,
          lastErrorCategory: null,
          lastAttemptId: null,
        });

        expect(await repo.countDeadLetterEvents(o.id, minutes(-5))).toBe(1);
      });

      it("updates a webhook source's name and active flag", async () => {
        const o = await org();

        const s = await repo.createWebhookSource({
          tenantId: o.id,
          provider: "github",
          name: "gh",
          secretCiphertext: envelope,
        });

        expect(await repo.updateWebhookSource(s.id, { active: false, name: "gh-old" })).toMatchObject({
          active: false,
          name: "gh-old",
        });

        expect(await repo.countWebhookSources(o.id)).toBe(1);

        await expect(repo.updateWebhookSource("missing", { active: true })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      });
    });
  });
}
