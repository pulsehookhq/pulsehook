import type { Server } from "node:http";
import type { Worker } from "bullmq";
import type { AppConfig } from "@pulsehook/config";
import type { ControlPlaneRepository, StorageRepository } from "@pulsehook/core";
import type { Platform } from "@pulsehook/platform";
import { createStorage } from "@pulsehook/storage";
import { createLogger, PulseHookMetrics, type Logger } from "@pulsehook/observability";
import {
  ConcurrencyLimiter,
  EditionJobScheduler,
  createEditionJobWorker,
  createDeliveryWorker,
  createRedisConnection,
  DeliveryQueue,
  OutboxPublisher,
  RealtimeBus,
  RedisCircuitBreakerStore,
  RedisRateLimiter,
  type DeliveryJobData,
  type JobName,
  type Redis,
} from "@pulsehook/queue";
import { EnvelopeEncryptionService, OutboundConnectionPool, type ssrfSafeRequest } from "@pulsehook/security";
import { DeliveryProcessor } from "./delivery/delivery-processor";
import { composeWorkerPlatform, type MaintenanceJob, type WorkerEdition } from "./edition";
import { OutboxPublishJob } from "./outbox/outbox-publish-job";
import { startHealthServer } from "./health-server";

export interface WorkerRuntimeOptions {
  logger?: Logger;
  metrics?: PulseHookMetrics;
  /** Test seams; production leaves these unset. */
  random?: () => number;
  send?: typeof ssrfSafeRequest;
  healthServer?: boolean;
  /** Set false to run without the event.outbox-publish scheduler/consumer (tests that drive runOnce() by hand). */
  outboxPublishJob?: boolean;
  /** Set false to run without the scheduled jobs an edition adds. */
  maintenanceJobs?: boolean;
  /** The commercial layer, when this process has one. */
  edition?: WorkerEdition;
}

/**
 * Explicit composition root for the worker process. The worker has no HTTP
 * API and a handful of collaborators, so it wires them by hand instead of
 * through Nest's DI container — every dependency is visible here, and tests
 * build the exact same object graph against real Redis/DB containers.
 */
export class WorkerRuntime {
  readonly logger: Logger;
  readonly metrics: PulseHookMetrics;
  readonly storage: StorageRepository;
  readonly controlPlaneRepository: ControlPlaneRepository;
  readonly platform: Platform;
  private readonly maintenanceJobs: MaintenanceJob[];
  private readonly startEdition: (() => Promise<void>) | undefined;
  private readonly closeEdition: (() => Promise<void>) | undefined;
  readonly processor: DeliveryProcessor;
  private readonly deliveryPool: OutboundConnectionPool | null;
  readonly outboxJob: OutboxPublishJob;
  private readonly redis: Redis;
  private readonly bullmqProducer: Redis;
  private readonly bullmqConsumer: Redis;
  private readonly subscriber: Redis;
  private readonly queue: DeliveryQueue;
  private readonly lockDurationMs: number;
  private worker: Worker<DeliveryJobData, unknown, JobName> | null = null;
  private maintenanceWorker: Worker<Record<string, never>, number, string> | null = null;
  private maintenanceScheduler: EditionJobScheduler | null = null;
  private stopListening: (() => Promise<void>) | null = null;
  private health: Server | null = null;
  private shuttingDown = false;

  constructor(
    private readonly config: AppConfig,
    private readonly opts: WorkerRuntimeOptions = {},
  ) {
    this.metrics = opts.metrics ?? new PulseHookMetrics(`${config.serviceName}-worker`);

    this.logger =
      opts.logger ??
      createLogger({
        service: `${config.serviceName}-worker`,
        environment: config.nodeEnv,
        level: config.logLevel,
        elasticsearch: {
          enabled: config.observability.elasticsearch.enabled,
          url: config.observability.elasticsearch.url,
        },
        onElasticsearchError: () => this.metrics.logTransportErrors.inc({ transport: "elasticsearch" }),
      });

    const onRedisError = (name: string) => (err: Error) => {
      this.metrics.infrastructureErrors.inc({ component: "redis" });
      this.logger.warn({ connection: name, err: { message: err.message } }, "redis connection error");
    };

    this.redis = createRedisConnection(config.redis.url, { connectionName: "pulsehook-worker" });

    this.bullmqProducer = createRedisConnection(config.redis.url, {
      forBullMq: true,
      connectionName: "pulsehook-worker-producer",
    });

    this.bullmqConsumer = createRedisConnection(config.redis.url, {
      forBullMq: true,
      connectionName: "pulsehook-worker-consumer",
    });

    this.subscriber = createRedisConnection(config.redis.url, { connectionName: "pulsehook-worker-sub" });
    this.redis.on("error", onRedisError("command"));
    this.bullmqProducer.on("error", onRedisError("bullmq-producer"));
    this.bullmqConsumer.on("error", onRedisError("bullmq-consumer"));
    this.subscriber.on("error", onRedisError("subscriber"));

    const bundle = createStorage(config.database);

    this.storage = bundle.storage;
    this.controlPlaneRepository = bundle.controlPlane;
    this.queue = new DeliveryQueue(this.bullmqProducer, config.retry);
    const encryption = new EnvelopeEncryptionService(config.encryption.currentKeyId, config.encryption.historicalKeys);
    const realtime = new RealtimeBus(this.redis);

    // The same platform services as the API, so both processes compile
    // and cache organization policy identically (ADR-018).
    const composed = composeWorkerPlatform(
      {
        config,
        storage: this.storage,
        repo: this.controlPlaneRepository,
        redis: this.redis,
        encryption,
        realtime,
        logger: this.logger,
        metrics: this.metrics,
      },
      opts.edition,
    );

    this.platform = composed.platform;
    this.maintenanceJobs = composed.jobs;
    this.startEdition = composed.start;
    this.closeEdition = composed.close;

    // Lock must outlive the slowest possible attempt, or BullMQ would treat an
    // in-flight delivery as stalled and hand it to another worker mid-request.
    // The request, every redirect hop included, ends at the total timeout;
    // the margin covers the database and Redis work around it.
    this.lockDurationMs = config.delivery.totalTimeoutMs + 30_000;

    const publisher = new OutboxPublisher(this.storage, this.queue, {
      onPublished: () => this.metrics.outboxPublished.inc(),
      onPublishError: (record, err) => {
        this.metrics.outboxPublishFailures.inc();
        this.logger.warn({ outboxRecordId: record.id, err: { message: err.message } }, "outbox publish failed");
      },
    });

    this.outboxJob = new OutboxPublishJob(
      publisher,
      { intervalMs: config.worker.outboxPollIntervalMs, batchSize: config.worker.outboxBatchSize },
      { producer: this.bullmqProducer, consumer: this.bullmqConsumer },
      this.logger,
      this.metrics,
    );

    this.deliveryPool = config.delivery.keepAlive
      ? new OutboundConnectionPool({
          connectionsPerPool: config.delivery.poolConnectionsPerOrigin,
          maxPools: config.delivery.poolMaxOrigins,
        })
      : null;

    this.processor = new DeliveryProcessor({
      config,
      storage: this.storage,
      encryption,
      circuitBreaker: new RedisCircuitBreakerStore(this.redis, config.circuitBreaker),
      rateLimiter: new RedisRateLimiter(this.redis),
      realtime,
      metrics: this.metrics,
      logger: this.logger,
      policy: this.platform.policy,
      concurrency: new ConcurrencyLimiter(this.redis),
      concurrencyLeaseMs: this.lockDurationMs,
      random: opts.random,
      send: opts.send,
      pool: this.deliveryPool,
    });
  }

  async start(): Promise<void> {
    await connectWithBackoff(() => this.storage.connect(), this.logger, "database");

    if (this.startEdition) await connectWithBackoff(this.startEdition, this.logger, "edition storage");

    this.stopListening = await this.platform.policy.listen(this.subscriber);

    const lockDurationMs = this.lockDurationMs;

    this.worker = createDeliveryWorker((job, token) => this.processor.process(job, token), {
      connection: this.bullmqConsumer,
      concurrency: this.config.worker.concurrency,
      retry: this.config.retry,
      lockDurationMs,
      random: this.opts.random,
    });

    this.worker.on("failed", (job, err) => {
      if (!job) return;

      this.metrics.workerJobs.inc({ job_name: job.name, result: "processing_error" });

      // Either BullMQ's processing retries ran out, or the job stalled more
      // than maxStalledCount times (its workers kept dying mid-job).
      const exhausted =
        job.attemptsMade >= (job.opts.attempts ?? 1) || /stalled more than allowable limit/i.test(err.message);

      if (exhausted) void this.processor.onProcessingExhausted(job, err);
    });

    this.worker.on("error", (err) => {
      this.metrics.infrastructureErrors.inc({ component: "bullmq" });
      this.logger.error({ err: { message: err.message } }, "bullmq worker error");
    });

    // BullMQ opens its own blocking connection and checks the Redis version
    // on it asynchronously. Closing the worker before that finishes rejects
    // the check with no listener (an unhandled "Connection is closed."), so
    // start() only returns once every connection is ready.
    await this.worker.waitUntilReady();

    if (this.opts.outboxPublishJob !== false) await this.outboxJob.start();

    if (this.opts.maintenanceJobs !== false && this.maintenanceJobs.length > 0) await this.startMaintenanceJobs();

    if (this.opts.healthServer !== false) {
      this.health = await startHealthServer(
        this.config.worker.healthPort,
        { ready: () => this.readiness() },
        this.metrics,
        this.config.auth.metricsAuthToken,
      );
    }

    this.logger.info(
      { concurrency: this.config.worker.concurrency, databaseDriver: this.config.database.driver, lockDurationMs },
      "pulsehook worker started",
    );
  }

  /** The jobs the edition adds, as cluster-wide schedulers on their own queue: one run per tick however many workers there are. */
  private async startMaintenanceJobs(): Promise<void> {
    const jobs = this.maintenanceJobs;

    this.maintenanceScheduler = new EditionJobScheduler(this.bullmqProducer);

    this.maintenanceWorker = createEditionJobWorker(Object.fromEntries(jobs.map((j) => [j.name, j.run])), {
      connection: this.bullmqConsumer,
    });

    this.maintenanceWorker.on("failed", (job, err) => {
      this.metrics.workerJobs.inc({ job_name: job?.name ?? "maintenance", result: "processing_error" });

      this.logger.warn({ job: job?.name, err: { message: err.message } }, "maintenance job failed; next tick retries");
    });

    this.maintenanceWorker.on("completed", (job) => this.metrics.workerJobs.inc({ job_name: job.name, result: "ok" }));

    this.maintenanceWorker.on("error", (err) => {
      this.metrics.infrastructureErrors.inc({ component: "bullmq" });
      this.logger.error({ err: { message: err.message } }, "maintenance worker error");
    });

    await this.maintenanceWorker.waitUntilReady();

    await this.maintenanceScheduler.ensure(jobs.map((j) => ({ name: j.name, everyMs: j.everyMs })));
  }

  async readiness(): Promise<{ ready: boolean; checks: Record<string, boolean> }> {
    const [database, redis] = await Promise.all([
      this.storage.ping(),
      this.redis
        .ping()
        .then((r) => r === "PONG")
        .catch(() => false),
    ]);

    const worker = this.worker?.isRunning() ?? false;

    return { ready: database && redis && worker && !this.shuttingDown, checks: { database, redis, worker } };
  }

  /**
   * Graceful shutdown: stop taking new work, let in-flight deliveries finish
   * (bounded by the shutdown timeout), then close connections. A job still
   * running at the deadline keeps its lock until it expires and is then
   * re-delivered by another worker — at-least-once, never silently lost.
   */
  async stop(): Promise<void> {
    if (this.shuttingDown) return;

    this.shuttingDown = true;
    this.logger.info("worker shutting down");
    await this.outboxJob.stop();

    if (this.maintenanceWorker) await this.maintenanceWorker.close().catch(() => undefined);

    await this.maintenanceScheduler?.close().catch(() => undefined);
    await this.stopListening?.().catch(() => undefined);

    if (this.worker) {
      const graceful = this.worker.close();

      const timedOut = await Promise.race([
        graceful.then(() => false),
        new Promise<boolean>((r) => setTimeout(() => r(true), this.config.worker.shutdownTimeoutMs).unref()),
      ]);

      if (timedOut) {
        this.logger.warn("shutdown timeout reached with jobs in flight; they will be retried after lock expiry");
        await this.worker.close(true);
      }
    }

    await this.queue.close().catch(() => undefined);
    await this.deliveryPool?.close();
    await new Promise<void>((resolve) => (this.health ? this.health.close(() => resolve()) : resolve()));
    await this.storage.disconnect().catch(() => undefined);
    await this.closeEdition?.().catch(() => undefined);

    for (const conn of [this.redis, this.bullmqProducer, this.bullmqConsumer, this.subscriber]) {
      await conn.quit().catch(() => conn.disconnect());
    }

    this.logger.info("worker stopped");
  }
}

async function connectWithBackoff(connect: () => Promise<void>, logger: Logger, component: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await connect();

      return;
    } catch (err) {
      if (attempt >= 10) throw err;

      const delay = Math.min(500 * 2 ** (attempt - 1), 10_000);

      logger.warn(
        { component, attempt, delayMs: delay, err: { message: (err as Error).message } },
        "infrastructure connect failed, retrying",
      );

      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
