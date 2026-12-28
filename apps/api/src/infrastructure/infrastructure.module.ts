import {
  Global,
  Inject,
  Module,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import type { AppConfig } from "@pulsehook/config";
import { ControlPlaneRepository, StorageRepository } from "@pulsehook/core";
import { buildPlatform, platformConfigFrom } from "@pulsehook/platform";
import { createStorage } from "@pulsehook/storage";
import { createLogger, PulseHookMetrics, type Logger } from "@pulsehook/observability";
import type { ApiPlatform, Edition } from "../edition";
import { SourceLookupCache } from "../ingestion/source-cache";
import {
  createRedisConnection,
  DeliveryQueue,
  IdempotencyStore,
  OutboxPublisher,
  RealtimeBus,
  RedisRateLimiter,
  type Redis,
} from "@pulsehook/queue";
import { EnvelopeEncryptionService, WebhookVerifierRegistry } from "@pulsehook/security";
import {
  APP_CONFIG,
  DELIVERY_QUEUE,
  ENCRYPTION,
  IDEMPOTENCY_STORE,
  LOGGER,
  METRICS,
  OUTBOX_PUBLISHER,
  PLATFORM,
  PLATFORM_SERVICES,
  RATE_LIMITER,
  REALTIME_BUS,
  REDIS,
  REDIS_BULLMQ,
  REDIS_SUBSCRIBER,
  SOURCE_CACHE,
  VERIFIERS,
} from "../tokens";

export interface InfrastructureOverrides {
  logger?: Logger;
  metrics?: PulseHookMetrics;
  /** The commercial layer, when this process has one. */
  edition?: Edition;
}

const STORAGE_BUNDLE = Symbol("STORAGE_BUNDLE");

/**
 * Composition root for the API process. This is the only place that knows
 * which concrete adapters back each port; business services inject the
 * abstractions (StorageRepository, ControlPlaneRepository, ...) by token.
 * Exactly one database is bound, selected from DATABASE_URL's scheme
 * (spec §4.4); both storage ports share its connection.
 */
@Global()
@Module({})
export class InfrastructureModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private stopListening: (() => Promise<void>) | null = null;

  constructor(
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(REDIS_BULLMQ) private readonly redisBullmq: Redis,
    @Inject(REDIS_SUBSCRIBER) private readonly redisSubscriber: Redis,
    @Inject(DELIVERY_QUEUE) private readonly queue: DeliveryQueue,
    @Inject(PLATFORM) private readonly platform: ApiPlatform,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(SOURCE_CACHE) private readonly sourceCache: SourceLookupCache,
  ) {}

  static forRoot(config: AppConfig, overrides: InfrastructureOverrides = {}): DynamicModule {
    const metrics = overrides.metrics ?? new PulseHookMetrics(`${config.serviceName}-api`);

    const logger =
      overrides.logger ??
      createLogger({
        service: `${config.serviceName}-api`,
        environment: config.nodeEnv,
        level: config.logLevel,
        elasticsearch: {
          enabled: config.observability.elasticsearch.enabled,
          url: config.observability.elasticsearch.url,
        },
        onElasticsearchError: () => metrics.logTransportErrors.inc({ transport: "elasticsearch" }),
      });

    const edition = overrides.edition ?? null;

    const redisProvider = (token: symbol, forBullMq: boolean, name: string) => ({
      provide: token,
      useFactory: () => {
        const conn = createRedisConnection(config.redis.url, { forBullMq, connectionName: name });

        conn.on("error", (err) => {
          metrics.infrastructureErrors.inc({ component: "redis" });
          logger.warn({ err: { message: err.message }, connection: name }, "redis connection error");
        });

        return conn;
      },
    });

    return {
      module: InfrastructureModule,
      global: true,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: LOGGER, useValue: logger },
        { provide: METRICS, useValue: metrics },
        {
          provide: STORAGE_BUNDLE,
          useFactory: async () => {
            const bundle = createStorage(config.database);

            await connectWithBackoff(() => bundle.storage.connect(), logger, "database");
            await edition?.seed?.(bundle.controlPlane, logger, config);

            return bundle;
          },
        },
        {
          provide: StorageRepository,
          inject: [STORAGE_BUNDLE],
          useFactory: (b: ReturnType<typeof createStorage>) => b.storage,
        },
        {
          provide: ControlPlaneRepository,
          inject: [STORAGE_BUNDLE],
          useFactory: (b: ReturnType<typeof createStorage>) => b.controlPlane,
        },
        redisProvider(REDIS, false, "pulsehook-api"),
        redisProvider(REDIS_BULLMQ, true, "pulsehook-api-bullmq"),
        redisProvider(REDIS_SUBSCRIBER, false, "pulsehook-api-sub"),
        { provide: IDEMPOTENCY_STORE, inject: [REDIS], useFactory: (redis: Redis) => new IdempotencyStore(redis) },
        { provide: RATE_LIMITER, inject: [REDIS], useFactory: (redis: Redis) => new RedisRateLimiter(redis) },
        {
          provide: SOURCE_CACHE,
          useFactory: () => new SourceLookupCache(config.sourceCache.ttlMs, config.sourceCache.maxEntries, metrics),
        },
        {
          provide: DELIVERY_QUEUE,
          inject: [REDIS_BULLMQ],
          useFactory: (redis: Redis) => new DeliveryQueue(redis, config.retry),
        },
        {
          provide: OUTBOX_PUBLISHER,
          inject: [StorageRepository, DELIVERY_QUEUE],
          useFactory: (storage: StorageRepository, queue: DeliveryQueue) =>
            new OutboxPublisher(storage, queue, {
              onPublished: () => metrics.outboxPublished.inc(),
              onPublishError: (record, err) => {
                metrics.outboxPublishFailures.inc();

                logger.warn(
                  { outboxRecordId: record.id, eventId: record.eventId, err: { message: err.message } },
                  "outbox fast-path publish failed; the outbox-publish job will retry",
                );
              },
            }),
        },
        { provide: REALTIME_BUS, inject: [REDIS], useFactory: (redis: Redis) => new RealtimeBus(redis) },
        {
          provide: ENCRYPTION,
          useFactory: () =>
            new EnvelopeEncryptionService(config.encryption.currentKeyId, config.encryption.historicalKeys),
        },
        { provide: VERIFIERS, useFactory: () => new WebhookVerifierRegistry() },
        {
          provide: PLATFORM,
          // The bundle itself, not the repositories derived from it: its factory resolves only after the edition's
          // seed, so an edition's buildPlatform always sees what seed opened (the Edition contract).
          inject: [STORAGE_BUNDLE, REDIS, ENCRYPTION, REALTIME_BUS],
          useFactory: (
            { storage, controlPlane: repo }: ReturnType<typeof createStorage>,
            redis: Redis,
            encryption: EnvelopeEncryptionService,
            realtime: RealtimeBus,
          ): ApiPlatform =>
            edition
              ? edition.buildPlatform({ config, storage, repo, redis, encryption, realtime, logger, metrics })
              : {
                  ...buildPlatform({ storage, repo, redis, config: platformConfigFrom(config), logger, metrics }),
                  quota: null,
                },
        },
        { provide: PLATFORM_SERVICES, useExisting: PLATFORM },
      ],
      exports: [
        APP_CONFIG,
        LOGGER,
        METRICS,
        StorageRepository,
        ControlPlaneRepository,
        REDIS,
        REDIS_BULLMQ,
        REDIS_SUBSCRIBER,
        IDEMPOTENCY_STORE,
        RATE_LIMITER,
        SOURCE_CACHE,
        DELIVERY_QUEUE,
        OUTBOX_PUBLISHER,
        REALTIME_BUS,
        ENCRYPTION,
        VERIFIERS,
        PLATFORM,
        PLATFORM_SERVICES,
      ],
    };
  }

  /** Other processes' policy invalidations evict this process's in-memory copies (ADR-018). */
  async onApplicationBootstrap(): Promise<void> {
    this.stopListening = await this.platform.policy.listen(this.redisSubscriber, (event) =>
      this.sourceCache.handleControlEvent(event),
    );
  }

  async onApplicationShutdown(): Promise<void> {
    await this.stopListening?.().catch(() => undefined);
    await this.queue.close().catch(() => undefined);
    await this.storage.disconnect().catch(() => undefined);

    for (const conn of [this.redis, this.redisBullmq, this.redisSubscriber]) {
      await conn.quit().catch(() => conn.disconnect());
    }

    this.logger.info("infrastructure connections closed");
  }
}

/** Bounded retry for startup connections (spec §26: don't rely on depends_on for readiness). */
async function connectWithBackoff(connect: () => Promise<void>, logger: Logger, component: string): Promise<void> {
  const maxAttempts = 10;

  for (let attempt = 1; ; attempt++) {
    try {
      await connect();

      return;
    } catch (err) {
      if (attempt >= maxAttempts) throw err;

      const delay = Math.min(500 * 2 ** (attempt - 1), 10_000);

      logger.warn(
        { component, attempt, delayMs: delay, err: { message: (err as Error).message } },
        "infrastructure connect failed, retrying",
      );

      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
