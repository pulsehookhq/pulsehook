import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WorkerRuntime } from "@pulsehook/worker/extension";
import { createLogger, PulseHookMetrics } from "@pulsehook/observability";
import { waitFor } from "../index";
import { E2E_ENV, startStack, type Stack } from "./harness";

/**
 * Worker crash mid-delivery (ADR-017, at-least-once): a real worker process
 * is SIGKILLed while its HTTP request to the downstream is in flight — no
 * shutdown hook runs, its BullMQ lock is simply never renewed. A replacement
 * worker must detect the stalled job and deliver the event, with the same
 * Idempotency-Key, without dead-lettering it.
 */

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const WORKER_MAIN = path.join(REPO_ROOT, "apps/worker/dist/main.js");

// The job lock is DELIVERY_TOTAL_TIMEOUT_MS x (redirects + 1) + 30 s, and
// BullMQ checks for stalled jobs every 30 s, so recovery takes 35-70 s here.
const CRASH_ENV = { DELIVERY_TOTAL_TIMEOUT_MS: "5000", DELIVERY_MAX_REDIRECTS: "0" };

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();

    srv.once("error", reject);

    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };

      srv.close(() => resolve(port));
    });
  });
}

// The same crash, on both database adapters: recovery relies on the outbox and attempt records, which each adapter
// implements separately (MongoDB with a replica set and multi-document transactions).
describe.each(["postgresql", "mongodb"] as const)("worker crash mid-delivery (%s + Redis + BullMQ)", (driver) => {
  let stack: Stack;
  let child: ChildProcess | null = null;
  let replacement: WorkerRuntime | null = null;
  const childOutput: string[] = [];

  beforeAll(async () => {
    stack = await startStack(driver, CRASH_ENV);
    // Only the worker processes started below may take delivery jobs.
    await stack.worker.stop();
  }, 240_000);

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");

    await replacement?.stop();
    await stack?.stop();
  });

  it("re-delivers a delivery whose worker was killed in flight, and dead-letters nothing", async () => {
    const { downstream, http, attemptsOf, dlqOf, secrets } = stack;

    // The first request hangs until long after the worker is dead; the
    // re-delivery succeeds.
    downstream.script("/crash", [
      { status: 200, delayMs: 60_000 },
      { status: 200, body: "ok" },
    ]);

    const s = await stack.scenario("crash", downstream.url("/crash"));

    const healthPort = await freePort();

    child = spawn(process.execPath, [WORKER_MAIN], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "test",
        LOG_LEVEL: "info",
        DATABASE_URL: stack.databaseUrl,
        REDIS_URL: stack.redisUrl,
        ADMIN_API_KEY: secrets.adminApiKey,
        ENCRYPTION_KEY_ID_CURRENT: "test-key-1",
        ENCRYPTION_KEY_CURRENT: secrets.encryptionKeyBase64,
        ...E2E_ENV,
        ...CRASH_ENV,
        WORKER_HEALTH_PORT: String(healthPort),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout!.on("data", (c: Buffer) => childOutput.push(c.toString("utf8")));
    child.stderr!.on("data", (c: Buffer) => childOutput.push(c.toString("utf8")));

    await waitFor(
      async () => {
        const res = await fetch(`http://127.0.0.1:${healthPort}/ready`);

        return res.status === 200;
      },
      { timeoutMs: 60_000, description: "worker process ready" },
    ).catch((err: Error) => {
      throw new Error(`${err.message}; worker output:\n${childOutput.join("").slice(-2000)}`);
    });

    const res = await s.send({ order: "crash-1" });

    expect(res.status).toBe(202);
    const eventId = res.body.eventId as string;

    // Kill the worker the moment its request reaches the downstream.
    await waitFor(async () => downstream.requestsTo("/crash").length === 1, {
      intervalMs: 10,
      description: "first delivery request in flight",
    });

    const exited = new Promise<NodeJS.Signals | null>((resolve) =>
      child!.once("exit", (_code, signal) => resolve(signal)),
    );

    child.kill("SIGKILL");
    expect(await exited).toBe("SIGKILL");

    // The killed attempt left no outcome behind, so the crash really
    // happened mid-flight rather than after a timeout or a response.
    expect(await attemptsOf(eventId)).toEqual([]);
    expect((await http("GET", `/api/v1/events/${eventId}`)).body.status).not.toBe("delivered");

    replacement = new WorkerRuntime(stack.config, {
      logger: createLogger({ service: "pulsehook-e2e", environment: "test", level: "info", destination: stack.logs }),
      metrics: new PulseHookMetrics("pulsehook-worker", { collectDefaults: false }),
      healthServer: false,
    });

    await replacement.start();

    await waitFor(async () => (await http("GET", `/api/v1/events/${eventId}`)).body.status === "delivered", {
      timeoutMs: 120_000,
      intervalMs: 500,
      description: "stalled delivery recovered by the replacement worker",
    });

    // At-least-once: the downstream saw the event twice, under one key.
    const requests = downstream.requestsTo("/crash");

    expect(requests).toHaveLength(2);

    for (const r of requests) {
      expect(r.headers["idempotency-key"]).toBe(eventId);
      expect(JSON.parse(r.body.toString("utf8"))).toEqual({ order: "crash-1" });
    }

    const attempts = await attemptsOf(eventId);

    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ outcome: "success", httpStatus: 200 });
    expect(await dlqOf(s.tenant.id as string)).toEqual([]);

    // The killed process never logged a secret either.
    const output = childOutput.join("");

    expect(output).toContain("pulsehook worker started");

    for (const secret of [secrets.adminApiKey, secrets.encryptionKeyBase64, s.source.signingSecret as string]) {
      expect(output).not.toContain(secret);
    }
  }, 240_000);
});
