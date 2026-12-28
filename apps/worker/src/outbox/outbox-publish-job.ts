import type { Worker } from "bullmq";
import type { Logger, PulseHookMetrics } from "@pulsehook/observability";
import {
  JOB_NAMES,
  OutboxPublishScheduler,
  createOutboxPublishWorker,
  type OutboxPublishJobData,
  type OutboxPublishJobName,
  type OutboxPublisher,
  type Redis,
} from "@pulsehook/queue";

export interface OutboxPublishJobOptions {
  intervalMs: number;
  batchSize: number;
  /** Upper bound on batches drained per job run, so one run can't monopolise a worker forever. */
  maxBatchesPerRun?: number;
}

/**
 * Consumer + scheduler of the `event.outbox-publish` job (ADR-009). This
 * replaces the earlier per-process setInterval poller: the tick is a BullMQ
 * job produced once per interval for the whole cluster, and the run itself
 * moves still-`pending` outbox rows into the delivery queue. This is what
 * guarantees a committed event is eventually queued even if the API's
 * fast-path publish failed or the API crashed right after committing.
 */
export class OutboxPublishJob {
  private readonly scheduler: OutboxPublishScheduler;
  private worker: Worker<OutboxPublishJobData, number, OutboxPublishJobName> | null = null;
  private stopped = false;

  constructor(
    private readonly publisher: OutboxPublisher,
    private readonly opts: OutboxPublishJobOptions,
    connections: { producer: Redis; consumer: Redis },
    private readonly logger: Logger,
    private readonly metrics: PulseHookMetrics,
  ) {
    this.scheduler = new OutboxPublishScheduler(connections.producer);
    this.consumer = connections.consumer;
  }

  private readonly consumer: Redis;

  async start(): Promise<void> {
    this.stopped = false;
    await this.scheduler.ensure({ intervalMs: this.opts.intervalMs, batchSize: this.opts.batchSize });

    this.worker = createOutboxPublishWorker(
      async (job) => {
        const published = await this.runOnce(job.data.batchSize);

        this.metrics.workerJobs.inc({ job_name: JOB_NAMES.OUTBOX_PUBLISH, result: "ok" });

        if (published > 0)
          this.logger.info({ published, jobId: job.id }, "outbox publish job published pending records");

        return published;
      },
      { connection: this.consumer },
    );

    this.worker.on("failed", (_job, err) => {
      this.metrics.workerJobs.inc({ job_name: JOB_NAMES.OUTBOX_PUBLISH, result: "processing_error" });
      this.metrics.outboxPublishFailures.inc();
      this.logger.warn({ err: { message: err.message } }, "outbox publish job failed; next tick will retry");
    });

    this.worker.on("error", (err) => {
      this.metrics.infrastructureErrors.inc({ component: "bullmq" });
      this.logger.error({ err: { message: err.message } }, "outbox publish worker error");
    });

    // As for the delivery worker: don't return before BullMQ's own
    // connections are initialized, or an early stop() races their setup.
    await this.worker.waitUntilReady();
    // Catch up immediately on startup rather than waiting a full interval.
    await this.scheduler.triggerNow(this.opts.batchSize).catch(() => undefined);
  }

  /** Drains pending outbox rows in batches until a short batch shows the backlog is cleared. */
  async runOnce(batchSize = this.opts.batchSize): Promise<number> {
    let total = 0;
    const maxBatches = this.opts.maxBatchesPerRun ?? 20;

    for (let i = 0; i < maxBatches; i++) {
      const published = await this.publisher.publishPendingBatch(batchSize);

      total += published;

      if (published < batchSize || this.stopped) break;
    }

    return total;
  }

  async stop(): Promise<void> {
    this.stopped = true;

    if (this.worker) await this.worker.close();

    this.worker = null;
    await this.scheduler.close().catch(() => undefined);
  }
}
