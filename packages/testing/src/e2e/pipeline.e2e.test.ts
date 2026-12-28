import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client as PgClient } from "pg";
import { createApiApp } from "@pulsehook/api/extension";
import { createLogger, PulseHookMetrics } from "@pulsehook/observability";
import { createStorageRepository } from "@pulsehook/storage";
import { EnvelopeEncryptionService } from "@pulsehook/security";
import { sha256Hex, type AppConfig } from "@pulsehook/config";
import { buildTestConfig, waitFor } from "../index";
import { E2E_ENV, startStack, type Json, type Stack } from "./harness";

/**
 * Full pipeline, real infrastructure, no mocks (spec §24.3):
 *   HTTP webhook → signature verification → idempotency → persistence (+outbox)
 *   → BullMQ → worker → SSRF check → downstream HTTP server → delivery persistence
 *   → metrics/logging assertions,
 * plus every failure path the spec lists.
 */

const PAYLOAD_SECRET_MARKER = "card-4242-4242-SECRET-MARKER";
const DOWNSTREAM_AUTH_SECRET = "Bearer downstream-secret-value-ZZ9";
const VIEWER_KEY = "viewer-key-0123456789abcdef-0123456789";

describe("PulseHook end-to-end pipeline (PostgreSQL + Redis + BullMQ + worker)", () => {
  let stack: Stack;
  let pg: PgClient;
  let infra: { databaseUrl: string; redisUrl: string };
  let secrets: Stack["secrets"];
  let config: AppConfig;
  let baseUrl: string;
  let worker: Stack["worker"];
  let downstream: Stack["downstream"];
  let logs: Stack["logs"];
  let signingSecrets: string[];
  let http: Stack["http"];
  let scenario: Stack["scenario"];
  let attemptsOf: Stack["attemptsOf"];
  let dlqOf: Stack["dlqOf"];

  async function metricsText(): Promise<string> {
    const res = await fetch(`${baseUrl}/metrics`);

    return res.text();
  }

  beforeAll(async () => {
    stack = await startStack("postgresql", {
      API_KEYS_JSON: JSON.stringify({
        "e2e-viewer": { keySha256: sha256Hex(VIEWER_KEY), role: "viewer", tenants: "*" },
      }),
    });

    ({ secrets, config, baseUrl, worker, downstream, logs, signingSecrets, http, scenario, attemptsOf, dlqOf } = stack);
    infra = { databaseUrl: stack.databaseUrl, redisUrl: stack.redisUrl };
    pg = new PgClient({ connectionString: stack.databaseUrl });
    await pg.connect();
  }, 240_000);

  afterAll(async () => {
    await pg?.end();
    await stack?.stop();
  });

  describe("health, readiness, metrics", () => {
    it("GET /health answers liveness without dependency checks", async () => {
      const res = await http("GET", "/health", { key: null });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ok");
    });

    it("GET /ready reports database and Redis as ready", async () => {
      const res = await http("GET", "/ready", { key: null });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: "ready", checks: { database: true, redis: true } });
    });

    it("GET /metrics serves Prometheus exposition", async () => {
      const text = await metricsText();

      expect(text).toContain("# TYPE pulsehook_http_requests_total counter");
    });

    it("GET /api/v1/status summarizes dependencies and queue depth for the dashboard (auth required)", async () => {
      expect((await http("GET", "/api/v1/status", { key: null })).status).toBe(401);
      const res = await http("GET", "/api/v1/status");

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ checks: { database: true, redis: true }, database: { driver: "postgresql" } });
      expect(typeof res.body.queue.waiting).toBe("number");
    });

    it("worker readiness reports its dependencies", async () => {
      expect(await worker.readiness()).toMatchObject({
        ready: true,
        checks: { database: true, redis: true, worker: true },
      });
    });
  });

  describe("happy path", () => {
    it("ingests, persists encrypted, queues, delivers with pinned SSRF-checked HTTP, and records the attempt", async () => {
      downstream.script("/happy", [{ status: 200, body: "ok" }]);

      const s = await scenario("happy", downstream.url("/happy"), {
        headers: { authorization: DOWNSTREAM_AUTH_SECRET },
      });

      const payload = { order: 1, card: PAYLOAD_SECRET_MARKER };

      const res = await s.send(payload, { eventId: "evt-happy-1" });

      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ status: "accepted", queuedDeliveries: 1 });
      const eventId = res.body.eventId as string;

      const [delivered] = await waitFor(
        async () => (downstream.requestsTo("/happy").length ? downstream.requestsTo("/happy") : null),
        {
          description: "downstream delivery",
        },
      );

      expect(JSON.parse(delivered!.body.toString("utf8"))).toEqual(payload);
      expect(delivered!.headers["idempotency-key"]).toBe(eventId);
      expect(delivered!.headers["x-pulsehook-event-id"]).toBe(eventId);
      expect(delivered!.headers["authorization"]).toBe(DOWNSTREAM_AUTH_SECRET);

      const attempts = await waitFor(async () => {
        const a = await attemptsOf(eventId);

        return a.length ? a : null;
      });

      expect(attempts[0]).toMatchObject({ attemptNumber: 1, outcome: "success", httpStatus: 200, isReplay: false });

      await waitFor(async () => (await http("GET", `/api/v1/events/${eventId}`)).body.status === "delivered", {
        description: "status delivered",
      });

      // Stored payload is an AES-256-GCM envelope, never the plaintext.
      const row = await pg.query("SELECT payload_ciphertext FROM events WHERE id = $1", [eventId]);
      const envelope = row.rows[0].payload_ciphertext as Json;

      expect(envelope).toMatchObject({ version: 1, algorithm: "AES-256-GCM", keyId: "test-key-1" });
      expect(JSON.stringify(row.rows[0])).not.toContain(PAYLOAD_SECRET_MARKER);

      // Management responses never include ciphertext or target header values.
      const eventView = (await http("GET", `/api/v1/events/${eventId}`)).body;

      expect(JSON.stringify(eventView)).not.toContain("ciphertext");
      const targetView = (await http("GET", `/api/v1/targets/${s.target.id}`)).body;

      expect(targetView.hasCustomHeaders).toBe(true);
      expect(JSON.stringify(targetView)).not.toContain("downstream-secret");

      const metrics = await metricsText();

      expect(metrics).toMatch(/pulsehook_webhook_ingestion_total\{provider="generic",outcome="accepted"[^}]*\} [1-9]/);
    });
  });

  describe("signature verification and idempotency", () => {
    it("rejects a malformed signature with 401 and persists nothing", async () => {
      downstream.script("/badsig", [{ status: 200 }]);
      const s = await scenario("badsig", downstream.url("/badsig"));
      const res = await s.send({ x: 1 }, { badSignature: true, eventId: "evt-badsig" });

      expect(res.status).toBe(401);
      const events = await http("GET", `/api/v1/tenants/${s.tenant.id}/events`);

      expect(events.body.items).toHaveLength(0);
      await new Promise((r) => setTimeout(r, 300));
      expect(downstream.requestsTo("/badsig")).toHaveLength(0);
    });

    it("treats a duplicate webhook as already accepted and delivers it once", async () => {
      downstream.script("/dup", [{ status: 200 }]);
      const s = await scenario("dup", downstream.url("/dup"));
      const first = await s.send({ n: 1 }, { eventId: "evt-dup-1" });
      const second = await s.send({ n: 1 }, { eventId: "evt-dup-1" });

      expect(first.status).toBe(202);
      expect(second.status).toBe(200);
      expect(second.body).toEqual({ status: "duplicate", eventId: first.body.eventId });
      await waitFor(async () => downstream.requestsTo("/dup").length === 1);
      await new Promise((r) => setTimeout(r, 500));
      expect(downstream.requestsTo("/dup")).toHaveLength(1);
    });

    it("lets exactly one of 10 concurrent duplicates through", async () => {
      downstream.script("/dup-concurrent", [{ status: 200 }]);
      const s = await scenario("dup-concurrent", downstream.url("/dup-concurrent"));

      const results = await Promise.all(
        Array.from({ length: 10 }, () => s.send({ n: 2 }, { eventId: "evt-dup-concurrent" })),
      );

      expect(results.filter((r) => r.status === 202)).toHaveLength(1);
      expect(results.filter((r) => r.status === 200 && r.body.status === "duplicate")).toHaveLength(9);
      const events = await http("GET", `/api/v1/tenants/${s.tenant.id}/events`);

      expect(events.body.items).toHaveLength(1);
    });

    it("rejects an oversized payload with 413 before any processing", async () => {
      const s = await scenario("oversized", downstream.url("/never"));
      const res = await s.send({ blob: "x".repeat(70_000) });

      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe("PAYLOAD_TOO_LARGE");
    });
  });

  describe("retry, timeout, permanent failure, DLQ", () => {
    it("retries a transient 500 with backoff and then succeeds", async () => {
      downstream.script("/flaky", [{ status: 500 }, { status: 503 }, { status: 200 }]);
      const s = await scenario("flaky", downstream.url("/flaky"));
      const eventId = (await s.send({ flaky: true })).body.eventId as string;

      const attempts = await waitFor(
        async () => {
          const a = await attemptsOf(eventId);

          return a.length === 3 ? a : null;
        },
        { description: "3 attempts" },
      );

      const ordered = [...attempts].sort((a, b) => a.attemptNumber - b.attemptNumber);

      expect(ordered.map((a) => [a.outcome, a.httpStatus])).toEqual([
        ["retryable_failure", 500],
        ["retryable_failure", 503],
        ["success", 200],
      ]);

      const hits = downstream.requestsTo("/flaky");

      expect(hits[1]!.at - hits[0]!.at).toBeGreaterThanOrEqual(45); // base delay 50ms (no jitter)
      expect(hits[2]!.at - hits[1]!.at).toBeGreaterThanOrEqual(95); // 2^1 * 50ms
      expect(hits[2]!.headers["x-pulsehook-delivery-attempt"]).toBe("3");
      expect(await dlqOf(s.tenant.id)).toHaveLength(0);
    });

    it("does not retry a permanent 400 and dead-letters it immediately", async () => {
      downstream.script("/bad-request", [{ status: 400 }]);
      const s = await scenario("permanent", downstream.url("/bad-request"));
      const eventId = (await s.send({ bad: true })).body.eventId as string;

      const dlq = await waitFor(
        async () => {
          const d = await dlqOf(s.tenant.id);

          return d.length ? d : null;
        },
        { description: "DLQ entry" },
      );

      expect(dlq[0]).toMatchObject({
        eventId,
        targetId: s.target.id,
        reason: "permanent_failure:http_4xx",
        attemptCount: 1,
        lastErrorCategory: "http_4xx",
      });

      expect(await attemptsOf(eventId)).toHaveLength(1);
      expect(downstream.requestsTo("/bad-request")).toHaveLength(1);
      expect((await http("GET", `/api/v1/events/${eventId}`)).body.status).toBe("dead_lettered");
    });

    it("logs the consumer's failure response on the attempt: sanitized headers, truncated body, error code", async () => {
      downstream.script("/logged-failure", [
        {
          status: 422,
          body: "e".repeat(6000),
          headers: { "x-request-id": "consumer-123", "set-cookie": "session=hunter2", "x-internal-token": "s3cr3t" },
        },
      ]);

      const s = await scenario("failure-log", downstream.url("/logged-failure"));
      const eventId = (await s.send({ log: true })).body.eventId as string;

      const attempts = await waitFor(
        async () => {
          const a = await attemptsOf(eventId);

          return a.length ? a : null;
        },
        { description: "failed attempt" },
      );

      const attempt = attempts[0]!;

      expect(attempt).toMatchObject({
        eventId,
        attemptNumber: 1,
        httpStatus: 422,
        outcome: "permanent_failure",
        errorCode: "HTTP_422",
      });

      expect(attempt.latencyMs).toBeGreaterThanOrEqual(0);
      expect(attempt.responseBody).toBe("e".repeat(4000));

      expect(attempt.responseHeaders).toMatchObject({
        "x-request-id": "consumer-123",
        "set-cookie": "[REDACTED]",
        "x-internal-token": "[REDACTED]",
      });

      expect(JSON.stringify(attempt)).not.toContain("hunter2");
      expect(JSON.stringify(attempt)).not.toContain("s3cr3t");
    });

    it("records an error code but no response capture when the consumer never answered", async () => {
      const s = await scenario("failure-log-net", "http://127.0.0.1:1/unreachable");
      const eventId = (await s.send({ net: true })).body.eventId as string;

      const attempts = await waitFor(
        async () => {
          const a = await attemptsOf(eventId);

          return a.length ? a : null;
        },
        { description: "failed attempt" },
      );

      expect(attempts[0]).toMatchObject({
        httpStatus: null,
        responseBody: null,
        responseHeaders: null,
      });

      expect(typeof attempts[0]!.errorCode).toBe("string");
    });

    it("does not capture a response on successful attempts", async () => {
      downstream.script("/logged-ok", [{ status: 200, body: "fine" }]);
      const s = await scenario("failure-log-ok", downstream.url("/logged-ok"));
      const eventId = (await s.send({ ok: true })).body.eventId as string;

      const attempts = await waitFor(
        async () => {
          const a = await attemptsOf(eventId);

          return a.length ? a : null;
        },
        { description: "successful attempt" },
      );

      expect(attempts[0]).toMatchObject({
        outcome: "success",
        errorCode: null,
        responseHeaders: null,
        responseBody: null,
      });
    });

    it("times out a slow downstream, retries to exhaustion, then dead-letters", async () => {
      downstream.script("/slow", [{ status: 200, delayMs: 2_000 }]);
      const s = await scenario("slow", downstream.url("/slow"), { timeoutMs: 300 });
      const eventId = (await s.send({ slow: true })).body.eventId as string;

      const dlq = await waitFor(
        async () => {
          const d = await dlqOf(s.tenant.id);

          return d.length ? d : null;
        },
        { timeoutMs: 20_000, description: "timeout DLQ" },
      );

      expect(dlq[0]).toMatchObject({
        reason: "retries_exhausted",
        attemptCount: 3,
        lastErrorCategory: "request_timeout",
      });

      const attempts = await attemptsOf(eventId);

      expect(attempts.every((a) => a.outcome === "timeout")).toBe(true);
    });
  });

  describe("SSRF protection", () => {
    it("blocks delivery to the cloud metadata address and dead-letters without retrying", async () => {
      const s = await scenario("ssrf-metadata", "http://169.254.169.254/latest/meta-data/");
      const eventId = (await s.send({ ssrf: 1 })).body.eventId as string;

      const dlq = await waitFor(async () => {
        const d = await dlqOf(s.tenant.id);

        return d.length ? d : null;
      });

      expect(dlq[0]).toMatchObject({ reason: "permanent_failure:ssrf_blocked", attemptCount: 1 });
      expect((await attemptsOf(eventId))[0]).toMatchObject({ outcome: "ssrf_blocked", httpStatus: null });
    });

    it("blocks loopback addresses outside the operator allowlist", async () => {
      downstream.script("/loopback", [{ status: 200 }]);
      const s = await scenario("ssrf-loopback", `http://127.0.0.2:${downstream.port}/loopback`);

      await s.send({ ssrf: 2 });

      const dlq = await waitFor(async () => {
        const d = await dlqOf(s.tenant.id);

        return d.length ? d : null;
      });

      expect(dlq[0]!.reason).toBe("permanent_failure:ssrf_blocked");
      expect(downstream.requestsTo("/loopback")).toHaveLength(0);
    });

    it("blocks a redirect from an allowed destination into the metadata service", async () => {
      downstream.script("/redirect-meta", [
        { redirectTo: "http://169.254.169.254/latest/meta-data/iam/security-credentials/" },
      ]);

      const s = await scenario("ssrf-redirect", downstream.url("/redirect-meta"));
      const eventId = (await s.send({ ssrf: 3 })).body.eventId as string;

      await waitFor(async () => (await dlqOf(s.tenant.id)).length === 1);
      expect(downstream.requestsTo("/redirect-meta")).toHaveLength(1);
      expect((await attemptsOf(eventId))[0]).toMatchObject({ outcome: "ssrf_blocked" });
      const workerMetrics = await worker.metrics.render();

      expect(workerMetrics.body).toMatch(/pulsehook_ssrf_blocked_total\{stage="redirect"[^}]*\} [1-9]/);
    });
  });

  describe("replay and DLQ replay", () => {
    it("replays a dead-lettered delivery after the downstream is fixed, without touching history", async () => {
      downstream.script("/dlq-replay", [{ status: 404 }]);
      const s = await scenario("dlq-replay", downstream.url("/dlq-replay"));
      const eventId = (await s.send({ replay: "dlq" })).body.eventId as string;

      const [entry] = await waitFor(async () => {
        const d = await dlqOf(s.tenant.id);

        return d.length ? d : null;
      });

      downstream.script("/dlq-replay", [{ status: 200 }]);
      const replay = await http("POST", `/api/v1/dlq/${entry!.id}/replay`);

      expect(replay.status).toBe(202);
      expect(replay.body).toMatchObject({ eventId, targetId: s.target.id, queued: true });

      const attempts = await waitFor(
        async () => {
          const a = await attemptsOf(eventId);

          return a.length === 2 ? a : null;
        },
        { description: "replay attempt" },
      );

      const ordered = [...attempts].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

      expect(ordered[0]).toMatchObject({ outcome: "permanent_failure", httpStatus: 404, isReplay: false });
      expect(ordered[1]).toMatchObject({ outcome: "success", httpStatus: 200, isReplay: true });
      // Same event identity delivered again; the DLQ record itself is preserved as history.
      expect(downstream.requestsTo("/dlq-replay")[1]!.headers["idempotency-key"]).toBe(eventId);
      expect(await dlqOf(s.tenant.id)).toHaveLength(1);

      const audit = await pg.query("SELECT initiated_by FROM replay_records WHERE original_event_id = $1", [eventId]);

      expect(audit.rows).toEqual([{ initiated_by: "root-admin" }]);
    });

    it("manually replays an already-delivered event to the same target", async () => {
      downstream.script("/manual-replay", [{ status: 200 }]);
      const s = await scenario("manual-replay", downstream.url("/manual-replay"));
      const eventId = (await s.send({ replay: "manual" })).body.eventId as string;

      await waitFor(async () => downstream.requestsTo("/manual-replay").length === 1);

      const res = await http("POST", `/api/v1/events/${eventId}/replay`, { body: { targetId: s.target.id } });

      expect(res.status).toBe(202);

      await waitFor(async () => downstream.requestsTo("/manual-replay").length === 2, {
        description: "replayed delivery",
      });

      const attempts = await waitFor(async () => {
        const a = await attemptsOf(eventId);

        return a.length === 2 ? a : null;
      });

      expect(attempts.filter((a) => a.isReplay)).toHaveLength(1);
    });

    it("rejects replay to a target of another tenant", async () => {
      const a = await scenario("replay-a", downstream.url("/x"));
      const b = await scenario("replay-b", downstream.url("/y"));

      downstream.script("/x", [{ status: 200 }]);
      const eventId = (await a.send({ cross: true })).body.eventId as string;
      const res = await http("POST", `/api/v1/events/${eventId}/replay`, { body: { targetId: b.target.id } });

      expect(res.status).toBe(400);
    });
  });

  describe("encryption integrity", () => {
    it("refuses to deliver a payload whose ciphertext was tampered with, and dead-letters it", async () => {
      downstream.script("/tamper", [{ status: 200 }]);
      const s = await scenario("tamper", downstream.url("/tamper"));

      await http("PATCH", `/api/v1/targets/${s.target.id}`, { body: { active: false } });
      const eventId = (await s.send({ tamper: true })).body.eventId as string;

      // Flip one byte of the stored ciphertext (simulating storage-level tampering).
      const row = await pg.query("SELECT payload_ciphertext FROM events WHERE id = $1", [eventId]);
      const envelope = row.rows[0].payload_ciphertext as Json;
      const bytes = Buffer.from(envelope.ciphertext as string, "base64");

      bytes[0] = bytes[0]! ^ 0xff;
      envelope.ciphertext = bytes.toString("base64");
      await pg.query("UPDATE events SET payload_ciphertext = $1 WHERE id = $2", [JSON.stringify(envelope), eventId]);

      await http("PATCH", `/api/v1/targets/${s.target.id}`, { body: { active: true } });

      expect((await http("POST", `/api/v1/events/${eventId}/replay`, { body: { targetId: s.target.id } })).status).toBe(
        202,
      );

      const [entry] = await waitFor(async () => {
        const d = await dlqOf(s.tenant.id);

        return d.length ? d : null;
      });

      expect(entry).toMatchObject({ reason: "permanent_failure:payload_integrity" });
      expect(downstream.requestsTo("/tamper")).toHaveLength(0);
      // Admin payload view also fails closed rather than returning garbage.
      expect((await http("GET", `/api/v1/events/${eventId}/payload`)).status).toBe(500);
    });
  });

  describe("durable queue publication (transactional outbox recovery)", () => {
    it("caches source lookups, yet a revoked source is refused on the very next webhook", async () => {
      downstream.script("/source-cache", [{ status: 200 }]);
      const s = await scenario("source-cache", downstream.url("/source-cache"));

      const hits = async () => {
        const m = await metricsText();

        return Number(/pulsehook_source_cache_total\{[^}]*result="hit"[^}]*\} (\d+)/.exec(m)?.[1] ?? 0);
      };

      const before = await hits();

      expect((await s.send({ n: 1 }, { eventId: "evt-cache-1" })).status).toBe(202); // miss: reads the database
      expect((await s.send({ n: 2 }, { eventId: "evt-cache-2" })).status).toBe(202); // hit: from memory
      expect((await s.send({ n: 3 }, { eventId: "evt-cache-3" })).status).toBe(202);
      expect((await hits()) - before).toBeGreaterThanOrEqual(2);

      // Revoke it. The default cache lives 5 s, so without eviction this would still be accepted.
      const revoke = await http("PATCH", `/api/v1/sources/${s.source.id}`, { body: { active: false } });

      expect(revoke.status).toBe(200);
      const refused = await s.send({ n: 4 }, { eventId: "evt-cache-4" });

      expect(refused.status).toBe(404);
      // And reactivating it is seen just as promptly.
      expect((await http("PATCH", `/api/v1/sources/${s.source.id}`, { body: { active: true } })).status).toBe(200);
      expect((await s.send({ n: 5 }, { eventId: "evt-cache-5" })).status).toBe(202);
    });

    it("reuses connections across deliveries to the same endpoint, while every delivery is still validated", async () => {
      downstream.script("/keepalive", [{ status: 200, body: "ok" }]);
      const s = await scenario("keepalive", downstream.url("/keepalive"));
      const before = downstream.connectionCount;
      const deliveries = 12;

      for (let i = 0; i < deliveries; i++) {
        const res = await s.send({ n: i }, { eventId: `evt-keepalive-${i}` });

        expect(res.status).toBe(202);

        await waitFor(async () => (downstream.requestsTo("/keepalive").length >= i + 1 ? true : null), {
          description: `delivery ${i + 1}`,
        });
      }

      // Twelve deliveries, a handful of sockets at most (the pool keeps up to DELIVERY_POOL_CONNECTIONS = 4 per endpoint).
      expect(downstream.connectionCount - before).toBeLessThanOrEqual(4);
    });

    it("delivers an event whose outbox row was committed but never enqueued (API crashed before publishing)", async () => {
      downstream.script("/outbox-recovery", [{ status: 200 }]);
      const s = await scenario("outbox-recovery", downstream.url("/outbox-recovery"));

      // Write the event + outbox row exactly as the API does, but skip the
      // fast-path publish — the state a crash right after COMMIT leaves behind.
      const storage = createStorageRepository(config.database);

      await storage.connect();

      const encryption = new EnvelopeEncryptionService(
        config.encryption.currentKeyId,
        config.encryption.historicalKeys,
      );

      const created = await storage.createEventWithOutbox({
        tenantId: s.tenant.id,
        webhookSourceId: s.source.id,
        provider: "generic",
        eventType: "order.created",
        externalEventId: null,
        idempotencyKey: `${s.source.id}:ext:crash-window`,
        payloadCiphertext: encryption.encrypt(Buffer.from('{"recovered":true}')),
        payloadMetadata: { contentType: "application/json", sizeBytes: 18, headerNames: [] },
        payloadHash: "n/a",
      });

      await storage.disconnect();
      expect(created!.outboxRecords).toHaveLength(1);

      const [hit] = await waitFor(
        async () => {
          const r = downstream.requestsTo("/outbox-recovery");

          return r.length ? r : null;
        },
        { description: "outbox-publish job recovery delivery" },
      );

      expect(hit!.body.toString()).toBe('{"recovered":true}');
      const outbox = await pg.query("SELECT status FROM outbox_records WHERE id = $1", [created!.outboxRecords[0]!.id]);

      expect(outbox.rows[0].status).toBe("published");
    });
  });

  describe("circuit breaker", () => {
    it("opens after repeated failures, stops calling the target, and exposes the state", async () => {
      downstream.script("/down", [{ status: 503 }]);
      const s = await scenario("breaker", downstream.url("/down"));

      await s.send({ cb: 1 });
      await waitFor(async () => (await dlqOf(s.tenant.id)).length === 1, { description: "first event exhausted" });
      await s.send({ cb: 2 });

      // threshold 5: event 1 used 3 attempts, event 2's 2nd attempt opens the breaker,
      // and its 3rd attempt is deferred instead of hitting the target.
      await waitFor(
        async () => (await http("GET", `/api/v1/targets/${s.target.id}`)).body.circuitBreaker?.state === "open",
        {
          description: "breaker open",
        },
      );

      await new Promise((r) => setTimeout(r, 800));
      expect(downstream.requestsTo("/down")).toHaveLength(5);
      const text = (await worker.metrics.render()).body;

      expect(text).toMatch(/pulsehook_circuit_breaker_open_total\{[^}]*\} [1-9]/);
      expect(text).toMatch(/pulsehook_circuit_breaker_rejections_total\{[^}]*\} [1-9]/);
    });
  });

  describe("admin API authentication and authorization", () => {
    it("requires a bearer key on management routes", async () => {
      expect((await http("GET", "/api/v1/tenants", { key: null })).status).toBe(401);
      expect((await http("GET", "/api/v1/tenants", { key: "wrong-key-wrong-key-wrong-key-12" })).status).toBe(401);
    });

    it("never accepts a webhook signature in place of an admin key", async () => {
      const res = await http("GET", "/api/v1/tenants", {
        key: null,
        headers: { "x-pulsehook-signature": "sha256=" + "a".repeat(64) },
      });

      expect(res.status).toBe(401);
    });

    it("enforces roles: a viewer can read but not mutate or read decrypted payloads", async () => {
      downstream.script("/roles", [{ status: 200 }]);
      const s = await scenario("roles", downstream.url("/roles"));
      const eventId = (await s.send({ roles: true })).body.eventId as string;

      expect((await http("GET", `/api/v1/events/${eventId}`, { key: VIEWER_KEY })).status).toBe(200);
      expect((await http("GET", `/api/v1/events/${eventId}/payload`, { key: VIEWER_KEY })).status).toBe(403);

      expect(
        (
          await http("POST", `/api/v1/tenants/${s.tenant.id}/targets`, {
            key: VIEWER_KEY,
            body: { name: "x", destinationUrl: "https://example.com" },
          })
        ).status,
      ).toBe(403);

      const payload = await http("GET", `/api/v1/events/${eventId}/payload`);

      expect(payload.status).toBe(200);
      expect(JSON.parse(Buffer.from(payload.body.bodyBase64 as string, "base64").toString())).toEqual({ roles: true });
    });

    it("isolates tenants for tenant-scoped keys (other tenants' resources are 404)", async () => {
      downstream.script("/iso", [{ status: 200 }]);
      const a = await scenario("iso-a", downstream.url("/iso"));
      const b = await scenario("iso-b", downstream.url("/iso"));
      const eventB = (await b.send({ iso: true })).body.eventId as string;

      const scopedKey = "scoped-key-for-tenant-a-0123456789abc";

      const scopedConfig = buildTestConfig({
        databaseUrl: infra.databaseUrl,
        redisUrl: infra.redisUrl,
        secrets,
        env: {
          // Same ingress settings as the harness (127.0.0.1, ephemeral port):
          // this second API instance must not claim the default port 8080.
          ...E2E_ENV,
          API_KEYS_JSON: JSON.stringify({
            "tenant-a-operator": { keySha256: sha256Hex(scopedKey), role: "operator", tenants: [a.tenant.id] },
          }),
        },
      });

      const scopedApi = await createApiApp(scopedConfig, {
        logger: createLogger({ service: "e2e-scoped", environment: "test", level: "silent", destination: logs }),
        metrics: new PulseHookMetrics("scoped", { collectDefaults: false }),
      });

      await scopedApi.listen(0, "127.0.0.1");
      const scopedUrl = (await scopedApi.getUrl()).replace("[::1]", "127.0.0.1");

      try {
        const get = (path: string) =>
          fetch(`${scopedUrl}${path}`, { headers: { authorization: `Bearer ${scopedKey}` } });

        expect((await get(`/api/v1/tenants/${a.tenant.id}/events`)).status).toBe(200);
        expect((await get(`/api/v1/tenants/${b.tenant.id}/events`)).status).toBe(404);
        expect((await get(`/api/v1/events/${eventB}`)).status).toBe(404);
        const list = (await (await get("/api/v1/tenants")).json()) as Json;

        expect(list.items.map((t: Json) => t.id)).toEqual([a.tenant.id]);
      } finally {
        await scopedApi.close();
      }
    });
  });

  describe("real-time updates (SSE)", () => {
    it("streams event and delivery updates to an authenticated subscriber using a single-use ticket", async () => {
      downstream.script("/sse", [{ status: 200 }]);
      const s = await scenario("sse", downstream.url("/sse"));

      expect((await fetch(`${baseUrl}/api/v1/stream?ticket=forged`)).status).toBe(401);
      const { ticket } = (await http("POST", "/api/v1/stream/ticket")).body as { ticket: string };

      const controller = new AbortController();
      const stream = await fetch(`${baseUrl}/api/v1/stream?ticket=${ticket}`, { signal: controller.signal });

      expect(stream.status).toBe(200);
      expect(stream.headers.get("content-type")).toContain("text/event-stream");

      const reader = stream.body!.getReader();
      let buffer = "";

      const received = (async () => {
        for (;;) {
          const { value, done } = await reader.read();

          if (done) return;

          buffer += Buffer.from(value).toString("utf8");

          if (buffer.includes("event: event.received") && buffer.includes("event: delivery.attempted")) return;
        }
      })();

      await new Promise((r) => setTimeout(r, 200));
      const eventId = (await s.send({ sse: true })).body.eventId as string;

      await Promise.race([received, new Promise((_, rej) => setTimeout(() => rej(new Error("SSE timeout")), 15_000))]);
      controller.abort();

      expect(buffer).toContain(`"eventId":"${eventId}"`);
      expect(buffer).not.toContain("ciphertext");
      // Tickets are single-use.
      expect((await fetch(`${baseUrl}/api/v1/stream?ticket=${ticket}`)).status).toBe(401);
    });
  });

  describe("structured logging and secret hygiene", () => {
    it("emits structured JSON logs with correlation ids", () => {
      const lines = logs.parsed();

      const completed = lines.find(
        (l) => l.msg === "request completed" && l.route === "/api/v1/webhooks/ingest/:tenantId",
      );

      expect(completed).toMatchObject({ level: "info", service: "pulsehook-e2e", environment: "test" });
      expect(typeof completed!.requestId).toBe("string");

      expect(
        lines.some(
          (l) =>
            l.msg === "delivery attempt completed" && typeof l.eventId === "string" && typeof l.targetId === "string",
        ),
      ).toBe(true);

      expect(lines.some((l) => l.audit === true && l.action === "event.payload_viewed")).toBe(true);
    });

    it("never logs signing secrets, API keys, encryption keys, target header secrets, or payload contents", () => {
      const text = logs.text();

      const forbidden = [
        secrets.adminApiKey,
        secrets.encryptionKeyBase64,
        VIEWER_KEY,
        DOWNSTREAM_AUTH_SECRET,
        "downstream-secret-value",
        PAYLOAD_SECRET_MARKER,
        ...signingSecrets,
      ];

      for (const secret of forbidden) {
        expect(text.includes(secret), `log output leaked a secret (${secret.slice(0, 6)}…)`).toBe(false);
      }
    });
  });
});
