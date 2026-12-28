import type { INestApplication } from "@nestjs/common";
import { MongoDBContainer } from "@testcontainers/mongodb";
import { RedisContainer } from "@testcontainers/redis";
import assert from "node:assert/strict";
import { createApiApp, NATIVE_INGRESS, type Edition, type NativeIngressService } from "@pulsehook/api/extension";
import { WorkerRuntime, type WorkerEdition } from "@pulsehook/worker/extension";
import { createLogger, PulseHookMetrics } from "@pulsehook/observability";
import type { AppConfig, RawEnv } from "@pulsehook/config";
import { buildTestConfig, generateTestSecrets, LogCapture, signGeneric, type TestSecrets } from "../index";
import { DownstreamServer } from "../downstream";
import { startPostgresRedis } from "../infra";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>;

export const E2E_ENV: RawEnv = {
  // Webhooks enter through the C++ ingress on an ephemeral port (ADR-002);
  // the management API stays on the Express port.
  INGRESS_MODE: "native",
  INGRESS_HOST: "127.0.0.1",
  INGRESS_PORT: "0",
  INGRESS_IO_BACKEND: "auto",
  DELIVERY_ALLOW_HTTP: "true",
  // Only the local downstream test server is opened; every other
  // private/loopback/metadata address stays blocked by SSRF policy.
  DELIVERY_PRIVATE_NETWORK_ALLOWLIST: "127.0.0.1/32",
  RETRY_MAX_ATTEMPTS: "3",
  RETRY_BASE_DELAY_MS: "50",
  RETRY_MAX_DELAY_MS: "200",
  RETRY_JITTER_FACTOR: "0",
  CB_FAILURE_THRESHOLD: "5",
  CB_OPEN_DURATION_MS: "60000",
  OUTBOX_POLL_INTERVAL_MS: "200",
  MAX_PAYLOAD_BYTES: "65536",
  RATE_LIMIT_INGEST_CAPACITY: "1000",
  RATE_LIMIT_INGEST_REFILL_PER_SEC: "1000",
  RATE_LIMIT_DELIVERY_CAPACITY: "1000",
  RATE_LIMIT_DELIVERY_REFILL_PER_SEC: "1000",
};

export interface Stack {
  driver: "postgresql" | "mongodb";
  config: AppConfig;
  secrets: TestSecrets;
  api: INestApplication;
  /** Management API (Express). */
  baseUrl: string;
  /** Webhook ingress (C++ addon); equals baseUrl when INGRESS_MODE=node. */
  ingressUrl: string;
  ingressPort: number | null;
  ingressBackend: string;
  worker: WorkerRuntime;
  downstream: DownstreamServer;
  logs: LogCapture;
  /** The database owner's URL, for test SQL; the processes use `config.database.url` (see `StackEditions.migrate`). */
  databaseUrl: string;
  redisUrl: string;
  signingSecrets: string[];
  http(
    method: string,
    path: string,
    opts?: { body?: unknown; raw?: Buffer; headers?: Record<string, string>; key?: string | null },
  ): Promise<{ status: number; body: Json; headers: Headers }>;
  scenario(name: string, destination: string, targetOpts?: Json): Promise<Scenario>;
  attemptsOf(eventId: string): Promise<Json[]>;
  dlqOf(tenantId: string): Promise<Json[]>;
  stop(): Promise<void>;
}

export interface Scenario {
  tenant: Json;
  source: Json;
  target: Json;
  send(
    payload: Json,
    opts?: { eventId?: string; badSignature?: boolean; eventType?: string },
  ): ReturnType<Stack["http"]>;
}

/**
 * Starts the whole system in-process against real containers: the compiled
 * API (listening on an ephemeral port), the compiled worker runtime (outbox
 * outbox-publish job + BullMQ consumer), and a scriptable downstream HTTP server.
 */
export interface StackEditions {
  api?: Edition;
  worker?: WorkerEdition;
  /**
   * An extension's own schema step: runs as the database's owner after the gateway's migrations, before the API
   * starts. It may return the URL the API and worker connect with instead (a role limited to the gateway's tables,
   * as a deployment runs them); `Stack.databaseUrl` stays the owner's, for test SQL.
   */
  migrate?: (databaseUrl: string, driver: "postgresql" | "mongodb") => Promise<void | { runtimeDatabaseUrl: string }>;
}

export async function startStack(
  driver: "postgresql" | "mongodb",
  env: RawEnv = {},
  editions: StackEditions = {},
): Promise<Stack> {
  let databaseUrl: string;
  let redisUrl: string;
  let stopInfra: () => Promise<void>;

  if (driver === "postgresql") {
    const infra = await startPostgresRedis();

    ({ databaseUrl, redisUrl } = infra);
    stopInfra = infra.stop;
  } else {
    const [mongo, redis] = await Promise.all([
      new MongoDBContainer("mongo:7").start(),
      new RedisContainer("redis:7-alpine").start(),
    ]);

    databaseUrl = `${mongo.getConnectionString()}/pulsehook?directConnection=true`;
    redisUrl = redis.getConnectionUrl();

    stopInfra = async () => {
      await Promise.all([mongo.stop(), redis.stop()]);
    };
  }

  const runtimeDatabaseUrl = (await editions.migrate?.(databaseUrl, driver))?.runtimeDatabaseUrl ?? databaseUrl;

  const downstream = new DownstreamServer();

  await downstream.start();
  const secrets = generateTestSecrets();

  const config = buildTestConfig({
    databaseUrl: runtimeDatabaseUrl,
    redisUrl,
    secrets,
    env: { ...E2E_ENV, ...env },
  });

  assert.equal(config.database.driver, driver);

  const logs = new LogCapture();
  const logger = createLogger({ service: "pulsehook-e2e", environment: "test", level: "info", destination: logs });

  const api = await createApiApp(config, {
    logger,
    metrics: new PulseHookMetrics("pulsehook-api", { collectDefaults: false }),
    edition: editions.api,
  });

  await api.listen(0, "127.0.0.1");
  const baseUrl = (await api.getUrl()).replace("[::1]", "127.0.0.1");
  const ingress = api.get<NativeIngressService>(NATIVE_INGRESS);
  const ingressPort = ingress.listeningPort;
  const ingressUrl = ingressPort === null ? baseUrl : `http://127.0.0.1:${ingressPort}`;
  const ingressBackend = ingress.snapshot().backend;

  const worker = new WorkerRuntime(config, {
    logger,
    metrics: new PulseHookMetrics("pulsehook-worker", { collectDefaults: false }),
    healthServer: false,
    edition: editions.worker,
  });

  await worker.start();

  const signingSecrets: string[] = [];

  const http: Stack["http"] = async (method, path, opts = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const key = opts.key === undefined ? secrets.adminApiKey : opts.key;

    if (key) headers.authorization = `Bearer ${key}`;

    let body: string | Buffer | undefined;

    if (opts.raw) body = opts.raw;
    else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers["content-type"] = "application/json";
    }

    const base = path.startsWith("/api/v1/webhooks/ingest") ? ingressUrl : baseUrl;
    const res = await fetch(`${base}${path}`, { method, headers, body });
    const text = await res.text();
    let json: Json = {};

    try {
      json = text ? (JSON.parse(text) as Json) : {};
    } catch {
      json = { text };
    }

    return { status: res.status, body: json, headers: res.headers };
  };

  const scenario: Stack["scenario"] = async (name, destination, targetOpts = {}) => {
    const tenant = (await http("POST", "/api/v1/tenants", { body: { name } })).body;

    const source = (
      await http("POST", `/api/v1/tenants/${tenant.id}/sources`, { body: { provider: "generic", name: `${name}-src` } })
    ).body;

    assert.ok(source.signingSecret, "the source was created without a signing secret");
    signingSecrets.push(source.signingSecret as string);

    const targetRes = await http("POST", `/api/v1/tenants/${tenant.id}/targets`, {
      body: { name: `${name}-target`, destinationUrl: destination, ...targetOpts },
    });

    assert.equal(targetRes.status, 201, `target creation answered ${targetRes.status}`);
    const target = targetRes.body;

    const send: Scenario["send"] = async (payload, opts = {}) => {
      const raw = Buffer.from(JSON.stringify(payload), "utf8");

      const signature = opts.badSignature
        ? "sha256=" + "0".repeat(64)
        : await signGeneric(source.signingSecret as string, raw);

      return http("POST", `/api/v1/webhooks/ingest/${tenant.id}?source=${source.id}`, {
        key: null,
        raw,
        headers: {
          "content-type": "application/json",
          "x-pulsehook-signature": signature,
          "x-pulsehook-event-type": opts.eventType ?? "order.created",
          ...(opts.eventId ? { "x-pulsehook-event-id": opts.eventId } : {}),
        },
      });
    };

    return { tenant, source, target, send };
  };

  return {
    driver,
    config,
    secrets,
    api,
    baseUrl,
    ingressUrl,
    ingressPort,
    ingressBackend,
    worker,
    downstream,
    logs,
    databaseUrl,
    redisUrl,
    signingSecrets,
    http,
    scenario,
    attemptsOf: async (eventId) =>
      (await http("GET", `/api/v1/events/${eventId}/attempts?limit=50`)).body.items as Json[],
    dlqOf: async (tenantId) => (await http("GET", `/api/v1/tenants/${tenantId}/dlq`)).body.items as Json[],
    stop: async () => {
      await worker.stop();
      await api.close();
      await downstream.stop();
      await stopInfra();
    },
  };
}
