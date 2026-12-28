import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "./logger";
import { PulseHookMetrics } from "./metrics";
import { ResilientStream } from "./resilient-stream";

function captureLogger(level = "info") {
  const lines: string[] = [];

  const destination = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });

  const logger = createLogger({ service: "test", environment: "test", level, destination });

  return { logger, lines: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe("createLogger", () => {
  it("emits structured JSON with service, environment, level and ISO timestamp", () => {
    const { logger, lines } = captureLogger();

    logger.info({ eventId: "evt_1" }, "hello");
    const [line] = lines();

    expect(line).toMatchObject({ service: "test", environment: "test", level: "info", eventId: "evt_1", msg: "hello" });
    expect(typeof line!.time).toBe("string");
  });

  it("redacts signature and authorization headers", () => {
    const { logger, lines } = captureLogger();

    logger.info({
      req: {
        headers: {
          authorization: "Bearer super-secret-admin-key",
          "stripe-signature": "t=1,v1=abcdef",
          "x-hub-signature-256": "sha256=deadbeef",
          "content-type": "application/json",
        },
      },
    });

    const serialized = JSON.stringify(lines()[0]);

    expect(serialized).not.toContain("super-secret-admin-key");
    expect(serialized).not.toContain("v1=abcdef");
    expect(serialized).not.toContain("deadbeef");
    expect(serialized).toContain("application/json");
  });

  it("redacts nested secret-like fields and raw payloads", () => {
    const { logger, lines } = captureLogger();

    logger.info({
      source: { secret: "whsec_live_123", name: "ok" },
      delivery: { rawBody: '{"card":"4242"}', payload: '{"ssn":"1"}', responseBody: "internal stack trace" },
      config: { adminApiKey: "k", encryptionKey: "e" },
    });

    const serialized = JSON.stringify(lines()[0]);

    for (const leaked of ["whsec_live_123", "4242", "ssn", "internal stack trace"]) {
      expect(serialized).not.toContain(leaked);
    }

    expect(serialized).toContain('"name":"ok"');
  });

  it("redacts secret-named fields at the top of the log object, not only one level down", () => {
    const { logger, lines } = captureLogger();

    logger.info({ token: "tok_top_level", password: "hunter2", rawBody: '{"card":"4242"}', note: "kept" });

    const serialized = JSON.stringify(lines()[0]);

    for (const leaked of ["tok_top_level", "hunter2", "4242"]) {
      expect(serialized).not.toContain(leaked);
    }

    expect(serialized).toContain('"note":"kept"');
  });

  it("stays operational when the Elasticsearch transport target is unreachable", async () => {
    const errors: Error[] = [];
    const destination = new Writable({ write: (_c, _e, cb) => cb() });

    const logger = createLogger({
      service: "test",
      environment: "test",
      level: "info",
      destination,
      elasticsearch: { enabled: true, url: "http://127.0.0.1:1" },
      onElasticsearchError: (err) => errors.push(err),
    });

    expect(() => {
      for (let i = 0; i < 20; i++) logger.info({ i }, "still logging");
    }).not.toThrow();

    await new Promise((r) => setTimeout(r, 300));
  });
});

describe("PulseHookMetrics", () => {
  it("renders Prometheus exposition format including domain metrics", async () => {
    const metrics = new PulseHookMetrics("test", { collectDefaults: false });

    metrics.webhooksIngested.inc({ provider: "github", outcome: "accepted" });
    metrics.ssrfBlocks.inc({ stage: "redirect" });
    metrics.circuitBreakerOpens.inc();
    const { contentType, body } = await metrics.render();

    expect(contentType).toContain("text/plain");
    expect(body).toContain('pulsehook_webhook_ingestion_total{provider="github",outcome="accepted",service="test"} 1');
    expect(body).toContain('pulsehook_ssrf_blocked_total{stage="redirect",service="test"} 1');
    expect(body).toContain("pulsehook_circuit_breaker_open_total");
  });

  it("declares no tenant/event/target id labels on any metric (cardinality guard)", async () => {
    const metrics = new PulseHookMetrics("test", { collectDefaults: false });
    const json = await metrics.registry.getMetricsAsJSON();
    const forbidden = ["tenant_id", "tenantId", "event_id", "eventId", "target_id", "targetId", "url"];

    for (const metric of json) {
      const labelNames = new Set(metric.values.flatMap((v) => Object.keys(v.labels)));

      for (const f of forbidden) expect(labelNames.has(f)).toBe(false);
    }

    const sources = metrics.registry
      .getMetricsAsArray()
      .map((m) => JSON.stringify((m as unknown as { labelNames: string[] }).labelNames ?? []));

    for (const s of sources) for (const f of forbidden) expect(s).not.toContain(`"${f}"`);
  });
});

describe("ResilientStream (optional log transport self-healing)", () => {
  class FakeTransport extends EventEmitter {
    readonly written: string[] = [];
    ended = false;
    write(chunk: string | Buffer): boolean {
      this.written.push(chunk.toString());

      return true;
    }

    end(): void {
      this.ended = true;
    }
  }

  it("drops a failed transport, keeps accepting writes, and reconnects after the retry delay", async () => {
    const created: FakeTransport[] = [];
    const errors: Error[] = [];

    const stream = new ResilientStream(
      () => {
        const t = new FakeTransport();

        created.push(t);

        return t;
      },
      (e) => errors.push(e),
      { retryMs: 50 },
    );

    const write = (s: string) => new Promise<void>((r) => stream.write(s, () => r()));

    await write("a");
    created[0]!.emit("error", new Error("bulk failed"));
    expect(stream.connected).toBe(false);
    expect(created[0]!.ended).toBe(true);
    await write("dropped-while-down");
    await new Promise((r) => setTimeout(r, 120));
    expect(stream.connected).toBe(true);
    await write("b");

    expect(created).toHaveLength(2);
    expect(created[0]!.written).toEqual(["a"]);
    expect(created[1]!.written).toEqual(["b"]);
    expect(errors).toHaveLength(1);
    stream.destroy();
  });

  it("reconnects after a dropped-document insertError (pino-elasticsearch's outage signal)", async () => {
    const created: FakeTransport[] = [];

    const stream = new ResilientStream(
      () => {
        const t = new FakeTransport();

        created.push(t);

        return t;
      },
      () => undefined,
      { retryMs: 20 },
    );

    created[0]!.emit("insertError", new Error("Dropped document"));
    await new Promise((r) => setTimeout(r, 60));
    expect(created).toHaveLength(2);
    expect(stream.connected).toBe(true);
    stream.destroy();
  });

  it("drops lines instead of buffering without bound when the destination is backed up", async () => {
    const errors: Error[] = [];
    const slow = Object.assign(new FakeTransport(), { writableLength: 10_000 });

    const stream = new ResilientStream(
      () => slow,
      (e) => errors.push(e),
      { maxBufferedBytes: 1_000 },
    );

    await new Promise<void>((r) => stream.write("x", () => r()));
    expect(slow.written).toHaveLength(0);
    expect(errors[0]?.message).toMatch(/backlog/);
    stream.destroy();
  });

  it("survives a transport factory that throws, retrying later", async () => {
    let attempts = 0;

    const stream = new ResilientStream(
      () => {
        attempts++;

        if (attempts === 1) throw new Error("cannot start worker");

        return new FakeTransport();
      },
      () => undefined,
      { retryMs: 30 },
    );

    expect(stream.connected).toBe(false);
    await new Promise((r) => setTimeout(r, 80));
    expect(stream.connected).toBe(true);
    stream.destroy();
  });
});
