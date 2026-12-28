import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WorkerRuntime } from "@pulsehook/worker/extension";
import { createLogger, PulseHookMetrics } from "@pulsehook/observability";
import { buildTestConfig, generateTestSecrets, LogCapture, startPostgresRedis, type TestInfra } from "../index";
import { E2E_ENV } from "./harness";

/**
 * A worker stopped right after start() (a SIGTERM during a rollout, or a
 * test that only needs the API) must shut down cleanly. BullMQ opens its own
 * blocking connection and checks the Redis version on it asynchronously;
 * closing before that check finished left an unhandled "Connection is
 * closed." rejection in about 1 of 12-25 cycles, which would crash a worker
 * mid-shutdown under Node's default unhandled-rejection mode.
 */
describe("worker runtime lifecycle (PostgreSQL + Redis + BullMQ)", () => {
  let infra: TestInfra;
  const rejections: string[] = [];
  const onRejection = (reason: unknown) => rejections.push(String((reason as Error)?.message ?? reason));

  beforeAll(async () => {
    infra = await startPostgresRedis();
    process.on("unhandledRejection", onRejection);
  }, 240_000);

  afterAll(async () => {
    process.off("unhandledRejection", onRejection);
    await infra?.stop();
  });

  it("stops cleanly right after start, every time", async () => {
    const config = buildTestConfig({
      databaseUrl: infra.databaseUrl,
      redisUrl: infra.redisUrl,
      secrets: generateTestSecrets(),
      env: E2E_ENV,
    });

    for (let i = 0; i < 30; i++) {
      const worker = new WorkerRuntime(config, {
        logger: createLogger({
          service: "pulsehook-e2e",
          environment: "test",
          level: "fatal",
          destination: new LogCapture(),
        }),
        metrics: new PulseHookMetrics("pulsehook-worker", { collectDefaults: false }),
        healthServer: false,
      });

      await worker.start();
      await worker.stop();
    }

    // Rejections from closed connections surface on a later tick.
    await new Promise((r) => setTimeout(r, 1_000));
    expect(rejections).toEqual([]);
  }, 120_000);
});
