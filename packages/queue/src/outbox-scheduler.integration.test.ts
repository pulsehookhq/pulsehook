import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { createRedisConnection, type Redis } from "./redis";
import { OutboxPublishScheduler, createOutboxPublishWorker } from "./outbox-scheduler";
import { JOB_NAMES } from "./jobs";

/**
 * The `event.outbox-publish` job (ADR-009) against real Redis/BullMQ: many
 * workers each upsert the same scheduler, yet each tick is one job run by
 * exactly one worker.
 */
describe("OutboxPublishScheduler (Testcontainers)", () => {
  let container: StartedRedisContainer;
  let url: string;
  const connections: Redis[] = [];

  const conn = (): Redis => {
    const c = createRedisConnection(url, { forBullMq: true });

    connections.push(c);

    return c;
  };

  beforeAll(async () => {
    container = await new RedisContainer("redis:7-alpine").start();
    url = container.getConnectionUrl();
  }, 120_000);

  afterAll(async () => {
    for (const c of connections) c.disconnect();

    await container?.stop();
  });

  it("deduplicates manual catch-up runs while one is still queued", async () => {
    const a = new OutboxPublishScheduler(conn());
    const b = new OutboxPublishScheduler(conn());

    await Promise.all([a.triggerNow(10), b.triggerNow(10), a.triggerNow(10)]);
    const counts = await a.queue.getJobCounts("waiting", "delayed");

    expect(counts.waiting).toBe(1);
    await a.queue.obliterate({ force: true });
    await Promise.all([a.close(), b.close()]);
  });

  it("three workers upserting the same scheduler run each tick exactly once", async () => {
    const intervalMs = 250;
    const schedulers = [0, 1, 2].map(() => new OutboxPublishScheduler(conn()));

    await Promise.all(schedulers.map((s) => s.ensure({ intervalMs, batchSize: 7 })));
    expect(await schedulers[0]!.queue.getJobSchedulersCount()).toBe(1);

    const runs: Array<{ worker: number; jobId: string | undefined; batchSize: number; name: string }> = [];

    const workers = [0, 1, 2].map((i) =>
      createOutboxPublishWorker(
        async (job) => {
          runs.push({ worker: i, jobId: job.id, batchSize: job.data.batchSize, name: job.name });

          return 0;
        },
        { connection: conn() },
      ),
    );

    const windowMs = 2_000;

    await new Promise((r) => setTimeout(r, windowMs));
    await Promise.all(workers.map((w) => w.close()));

    // One job per tick for the whole cluster — not one per worker.
    const ticks = windowMs / intervalMs;

    expect(runs.length).toBeGreaterThanOrEqual(ticks - 3);
    expect(runs.length).toBeLessThanOrEqual(ticks + 2);
    expect(new Set(runs.map((r) => r.jobId)).size).toBe(runs.length);
    expect(runs.every((r) => r.name === JOB_NAMES.OUTBOX_PUBLISH && r.batchSize === 7)).toBe(true);

    // Re-upserting (e.g. a worker restart with a new interval) replaces, never duplicates.
    await schedulers[1]!.ensure({ intervalMs: 500, batchSize: 7 });
    const list = await schedulers[0]!.queue.getJobSchedulers();

    expect(list).toHaveLength(1);
    expect(list[0]!.every).toBe(500);

    await schedulers[0]!.queue.obliterate({ force: true });
    await Promise.all(schedulers.map((s) => s.close()));
  });
});
