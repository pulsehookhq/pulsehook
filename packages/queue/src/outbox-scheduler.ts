import { Queue, Worker, type Job, type Processor } from "bullmq";
import { JOB_NAMES, MAINTENANCE_QUEUE_NAME, OUTBOX_PUBLISH_SCHEDULER_ID, type OutboxPublishJobData } from "./jobs";
import type { Redis } from "./redis";
import { SECONDS_PER_DAY, MS_PER_MINUTE } from "@pulsehook/core";

export type OutboxPublishJobName = typeof JOB_NAMES.OUTBOX_PUBLISH;

export type OutboxPublishJob = Job<OutboxPublishJobData, number, OutboxPublishJobName>;

/**
 * Recovery half of the transactional outbox as a BullMQ job (brief §6,
 * ADR-009): `event.outbox-publish` runs every `intervalMs` cluster-wide.
 * A BullMQ job scheduler produces exactly one job per tick regardless of
 * how many workers are running, so N replicas do not scan the outbox N
 * times; whichever worker picks the job up publishes pending rows.
 * Every worker upserts the same scheduler id at startup, which is
 * idempotent, so there is no leader election to get wrong.
 */
export class OutboxPublishScheduler {
  readonly queue: Queue<OutboxPublishJobData, number, OutboxPublishJobName>;

  constructor(connection: Redis) {
    this.queue = new Queue<OutboxPublishJobData, number, OutboxPublishJobName>(MAINTENANCE_QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        removeOnComplete: { count: 100 },
        removeOnFail: { age: SECONDS_PER_DAY, count: 500 },
      },
    });
  }

  async ensure(opts: { intervalMs: number; batchSize: number }): Promise<void> {
    // BullMQ types the scheduler id with the queue's job-name generic; the
    // id is a scheduler key, not a job name, so widen the queue type here.
    const queue = this.queue as unknown as Queue<OutboxPublishJobData, number, string>;

    await queue.upsertJobScheduler(
      OUTBOX_PUBLISH_SCHEDULER_ID,
      { every: opts.intervalMs },
      { name: JOB_NAMES.OUTBOX_PUBLISH, data: { batchSize: opts.batchSize } },
    );
  }

  /** Enqueue one immediate run (startup catch-up, tests). Deduplicated while a manual run is still queued. */
  async triggerNow(batchSize: number): Promise<void> {
    await this.queue.add(JOB_NAMES.OUTBOX_PUBLISH, { batchSize }, { jobId: "outbox-publish-manual" });
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

export function createOutboxPublishWorker(
  processor: Processor<OutboxPublishJobData, number, OutboxPublishJobName>,
  opts: { connection: Redis; lockDurationMs?: number },
): Worker<OutboxPublishJobData, number, OutboxPublishJobName> {
  return new Worker<OutboxPublishJobData, number, OutboxPublishJobName>(MAINTENANCE_QUEUE_NAME, processor, {
    connection: opts.connection,
    // One pass at a time per worker; publishing is idempotent per outbox
    // row anyway, so overlap across workers is safe, just wasteful.
    concurrency: 1,
    lockDuration: opts.lockDurationMs ?? MS_PER_MINUTE,
  });
}
