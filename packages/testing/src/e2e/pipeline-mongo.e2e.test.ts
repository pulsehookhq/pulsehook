import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoClient } from "mongodb";
import { createStorageRepository } from "@pulsehook/storage";
import { EnvelopeEncryptionService } from "@pulsehook/security";
import { waitFor } from "../index";
import { startStack, type Json, type Stack } from "./harness";

/**
 * The same pipeline with DATABASE_URL=mongodb://… — proving the API and worker
 * run unchanged on the MongoDB adapter (spec §35 "MongoDB mode works"), not
 * just that the adapter passes its storage contract in isolation.
 */
describe("PulseHook end-to-end pipeline in MongoDB mode (Mongo replica set + Redis + BullMQ + worker)", () => {
  let stack: Stack;
  let mongo: MongoClient;
  const MARKER = "mongo-mode-SECRET-payload-marker";

  beforeAll(async () => {
    stack = await startStack("mongodb");
    mongo = await MongoClient.connect(stack.databaseUrl);
  }, 240_000);

  afterAll(async () => {
    await mongo?.close();
    await stack?.stop();
  });

  it("binds the MongoDB adapter and reports ready", async () => {
    const status = await stack.http("GET", "/api/v1/status");

    expect(status.body).toMatchObject({ checks: { database: true, redis: true }, database: { driver: "mongodb" } });
    expect((await stack.http("GET", "/ready", { key: null })).status).toBe(200);
    expect((await stack.worker.readiness()).ready).toBe(true);
  });

  it("ingests, encrypts at rest, and delivers", async () => {
    stack.downstream.script("/m-happy", [{ status: 200 }]);
    const s = await stack.scenario("m-happy", stack.downstream.url("/m-happy"));
    const res = await s.send({ secret: MARKER }, { eventId: "m-evt-1" });

    expect(res.status).toBe(202);
    const eventId = res.body.eventId as string;

    const [hit] = await waitFor(async () =>
      stack.downstream.requestsTo("/m-happy").length ? stack.downstream.requestsTo("/m-happy") : null,
    );

    expect(JSON.parse(hit!.body.toString())).toEqual({ secret: MARKER });
    expect(hit!.headers["idempotency-key"]).toBe(eventId);

    const doc = await mongo
      .db()
      .collection("events")
      .findOne({ _id: eventId as never });

    expect(doc?.payloadCiphertext).toMatchObject({ version: 1, algorithm: "AES-256-GCM", keyId: "test-key-1" });
    expect(JSON.stringify(doc)).not.toContain(MARKER);
    await waitFor(async () => (await stack.http("GET", `/api/v1/events/${eventId}`)).body.status === "delivered");
  });

  it("deduplicates concurrent duplicates (Redis fast path + Mongo unique index backstop)", async () => {
    stack.downstream.script("/m-dup", [{ status: 200 }]);
    const s = await stack.scenario("m-dup", stack.downstream.url("/m-dup"));
    const results = await Promise.all(Array.from({ length: 8 }, () => s.send({ d: 1 }, { eventId: "m-dup-1" })));

    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(await mongo.db().collection("events").countDocuments({ tenantId: s.tenant.id })).toBe(1);
    await waitFor(async () => stack.downstream.requestsTo("/m-dup").length === 1);
  });

  it("retries transient failures then succeeds", async () => {
    stack.downstream.script("/m-flaky", [{ status: 502 }, { status: 200 }]);
    const s = await stack.scenario("m-flaky", stack.downstream.url("/m-flaky"));
    const eventId = (await s.send({ f: 1 })).body.eventId as string;

    const attempts = await waitFor(async () => {
      const a = await stack.attemptsOf(eventId);

      return a.length === 2 ? a : null;
    });

    expect(attempts.map((a: Json) => a.outcome).sort()).toEqual(["retryable_failure", "success"]);
  });

  it("dead-letters a permanent failure and replays it from the DLQ", async () => {
    stack.downstream.script("/m-dlq", [{ status: 422 }]);
    const s = await stack.scenario("m-dlq", stack.downstream.url("/m-dlq"));
    const eventId = (await s.send({ q: 1 })).body.eventId as string;

    const [entry] = await waitFor(async () => {
      const d = await stack.dlqOf(s.tenant.id);

      return d.length ? d : null;
    });

    expect(entry).toMatchObject({ eventId, reason: "permanent_failure:http_4xx" });

    stack.downstream.script("/m-dlq", [{ status: 200 }]);
    expect((await stack.http("POST", `/api/v1/dlq/${entry!.id}/replay`)).status).toBe(202);

    const attempts = await waitFor(async () => {
      const a = await stack.attemptsOf(eventId);

      return a.length === 2 ? a : null;
    });

    expect(attempts.find((a: Json) => a.isReplay)).toMatchObject({ outcome: "success" });
    expect(await mongo.db().collection("replay_records").countDocuments({ originalEventId: eventId })).toBe(1);
  });

  it("recovers an event committed to MongoDB but never enqueued (event.outbox-publish job)", async () => {
    stack.downstream.script("/m-outbox", [{ status: 200 }]);
    const s = await stack.scenario("m-outbox", stack.downstream.url("/m-outbox"));
    const storage = createStorageRepository(stack.config.database);

    await storage.connect();

    const encryption = new EnvelopeEncryptionService(
      stack.config.encryption.currentKeyId,
      stack.config.encryption.historicalKeys,
    );

    const created = await storage.createEventWithOutbox({
      tenantId: s.tenant.id,
      webhookSourceId: s.source.id,
      provider: "generic",
      eventType: "x",
      externalEventId: null,
      idempotencyKey: `${s.source.id}:ext:mongo-crash-window`,
      payloadCiphertext: encryption.encrypt(Buffer.from('{"m":"recovered"}')),
      payloadMetadata: { contentType: "application/json", sizeBytes: 17, headerNames: [] },
      payloadHash: "n/a",
    });

    await storage.disconnect();

    await waitFor(async () => stack.downstream.requestsTo("/m-outbox").length === 1, {
      description: "outbox-publish job delivery",
    });

    const outbox = await mongo
      .db()
      .collection("outbox_records")
      .findOne({ _id: created!.outboxRecords[0]!.id as never });

    expect(outbox?.status).toBe("published");
  });

  it("enforces SSRF policy identically in MongoDB mode", async () => {
    const s = await stack.scenario("m-ssrf", "http://169.254.169.254/latest/meta-data/");

    await s.send({ ssrf: true });

    const [entry] = await waitFor(async () => {
      const d = await stack.dlqOf(s.tenant.id);

      return d.length ? d : null;
    });

    expect(entry!.reason).toBe("permanent_failure:ssrf_blocked");
  });

  it("does not leak secrets or payloads into logs", () => {
    const text = stack.logs.text();

    for (const secret of [
      stack.secrets.adminApiKey,
      stack.secrets.encryptionKeyBase64,
      MARKER,
      ...stack.signingSecrets,
    ]) {
      expect(text.includes(secret)).toBe(false);
    }
  });
});
