import { Queue, Worker, type Job, type JobsOptions, type Processor, type WorkerOptions } from "bullmq";
import { computeBackoffMs, type BackoffConfig, SECONDS_PER_DAY } from "@pulsehook/core";
import { QUEUE_NAME, deliveryJobId, jobNameForOrigin, type DeliveryJobData, type JobName } from "./jobs";
import type { Redis } from "./redis";

export interface QueueRetentionConfig {
  completedAgeSeconds: number;
  completedCount: number;
  failedAgeSeconds: number;
  failedCount: number;
}

export const DEFAULT_RETENTION: QueueRetentionConfig = {
  completedAgeSeconds: SECONDS_PER_DAY,
  completedCount: 10_000,
  failedAgeSeconds: 7 * SECONDS_PER_DAY,
  failedCount: 50_000,
};

function defaultJobOptions(retry: BackoffConfig, retention: QueueRetentionConfig): JobsOptions {
  return {
    attempts: retry.maxAttempts,
    // "custom" routes every retry delay through computeBackoffMs (exponential
    // + jitter, spec §13) via the Worker's backoffStrategy below, so the
    // backoff math has exactly one implementation (packages/core).
    backoff: { type: "custom" },
    removeOnComplete: { age: retention.completedAgeSeconds, count: retention.completedCount },
    removeOnFail: { age: retention.failedAgeSeconds, count: retention.failedCount },
  };
}

/** Producer side, used by the outbox publisher and the replay endpoint. */
export class DeliveryQueue {
  readonly queue: Queue<DeliveryJobData, unknown, JobName>;

  constructor(connection: Redis, retry: BackoffConfig, retention: QueueRetentionConfig = DEFAULT_RETENTION) {
    this.queue = new Queue<DeliveryJobData, unknown, JobName>(QUEUE_NAME, {
      connection,
      defaultJobOptions: defaultJobOptions(retry, retention),
    });
  }

  /**
   * Idempotent per outbox row: a deterministic jobId means re-publishing the
   * same outbox row (publisher crashed between enqueue and marking the row
   * published) does not create a second job while the first still exists.
   */
  async enqueueDelivery(data: DeliveryJobData): Promise<Job<DeliveryJobData, unknown, JobName>> {
    return this.queue.add(jobNameForOrigin(data.origin), data, { jobId: deliveryJobId(data.outboxRecordId) });
  }

  async depth(): Promise<Record<string, number>> {
    return this.queue.getJobCounts("waiting", "active", "delayed", "failed", "completed", "prioritized");
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

export interface DeliveryWorkerOptions {
  connection: Redis;
  concurrency: number;
  retry: BackoffConfig;
  random?: () => number;
  /** Lock duration must exceed the longest possible delivery (total timeout + redirects), or BullMQ will consider the job stalled and hand it to another worker mid-flight. */
  lockDurationMs: number;
}

export function createDeliveryWorker(
  processor: Processor<DeliveryJobData, unknown, JobName>,
  opts: DeliveryWorkerOptions,
): Worker<DeliveryJobData, unknown, JobName> {
  const workerOptions: WorkerOptions = {
    connection: opts.connection,
    concurrency: opts.concurrency,
    lockDuration: opts.lockDurationMs,
    // A job whose worker died mid-processing is detected as stalled and
    // re-queued rather than lost (spec §35: "worker crashes do not silently
    // lose durable events"). After maxStalledCount it is failed instead of
    // looping forever; the outbox row + DB state still record it.
    maxStalledCount: 2,
    settings: {
      backoffStrategy: (attemptsMade: number) => computeBackoffMs(Math.max(1, attemptsMade), opts.retry, opts.random),
    },
  };

  return new Worker<DeliveryJobData, unknown, JobName>(QUEUE_NAME, processor, workerOptions);
}
