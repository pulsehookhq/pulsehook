import { Queue, Worker, type Job } from "bullmq";
import type { Redis } from "./redis";
import { SECONDS_PER_DAY } from "@pulsehook/core";

/**
 * Scheduled jobs an edition adds to the worker, on their own
 * queue so data-plane maintenance (`event.outbox-publish`) is never delayed by
 * them. The queue name and scheduler ids predate the rename and are kept, so
 * existing schedules carry on rather than run twice.
 */
export const EDITION_JOBS_QUEUE_NAME = "pulsehook-control-plane";

const SCHEDULER_ID_PREFIX = "control-plane:";

/** Every worker upserts the same schedulers; BullMQ produces one job per tick cluster-wide (as for the outbox job). */
export class EditionJobScheduler {
  readonly queue: Queue<Record<string, never>, number, string>;

  constructor(connection: Redis) {
    this.queue = new Queue<Record<string, never>, number, string>(EDITION_JOBS_QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        removeOnComplete: { count: 100 },
        removeOnFail: { age: SECONDS_PER_DAY, count: 500 },
      },
    });
  }

  async ensure(schedules: Array<{ name: string; everyMs: number }>): Promise<void> {
    for (const s of schedules) {
      await this.queue.upsertJobScheduler(
        `${SCHEDULER_ID_PREFIX}${s.name}`,
        { every: s.everyMs },
        { name: s.name, data: {} },
      );
    }
  }

  async triggerNow(name: string): Promise<void> {
    await this.queue.add(name, {}, { jobId: `${name.replace(".", "-")}-manual` });
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

export function createEditionJobWorker(
  handlers: Record<string, () => Promise<number>>,
  opts: { connection: Redis },
): Worker<Record<string, never>, number, string> {
  return new Worker<Record<string, never>, number, string>(
    EDITION_JOBS_QUEUE_NAME,
    async (job: Job<Record<string, never>, number, string>) => {
      const handler = handlers[job.name];

      if (!handler) return 0;

      return handler();
    },
    { connection: opts.connection, concurrency: 1 },
  );
}
