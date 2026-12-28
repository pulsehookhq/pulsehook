import { timingSafeEqual, createHash } from "node:crypto";
import { Controller, Get, Headers, Inject, Res } from "@nestjs/common";
import { ApiBearerAuth, ApiExcludeEndpoint, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import type { AppConfig } from "@pulsehook/config";
import {
  AuthenticationError,
  ControlPlaneRepository,
  StorageRepository,
  MS_PER_MINUTE,
  HttpHeader,
} from "@pulsehook/core";
import type { PulseHookMetrics } from "@pulsehook/observability";
import type { DeliveryQueue, Redis } from "@pulsehook/queue";
import { Public, StaffOnly } from "../common/auth/auth.guard";
import { extractBearer } from "../common/auth/principal";
import { NativeIngressService } from "../ingress/native-ingress.service";
import { APP_CONFIG, DELIVERY_QUEUE, METRICS, REDIS } from "../tokens";

async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });

  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Organization counts are a database aggregate; refresh them at most this often on scrape. */
const ORGANIZATION_GAUGE_REFRESH_MS = MS_PER_MINUTE;

@ApiTags("health")
@Controller()
export class HealthController {
  private organizationGaugesAt = 0;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(ControlPlaneRepository) private readonly repo: ControlPlaneRepository,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(DELIVERY_QUEUE) private readonly queue: DeliveryQueue,
    @Inject(METRICS) private readonly metrics: PulseHookMetrics,
    private readonly ingress: NativeIngressService,
  ) {}

  @Public()
  @Get("health")
  @ApiOperation({ summary: "Liveness: is the process alive? Never checks dependencies." })
  health() {
    return { status: "ok", uptimeSeconds: Math.round(process.uptime()) };
  }

  @Public()
  @Get("ready")
  @ApiOperation({
    summary: "Readiness: can this instance safely accept work?",
    description: "Checks Redis and the configured database. Elasticsearch is optional and never affects readiness.",
  })
  async ready(@Res({ passthrough: true }) res: Response) {
    const checks = await this.dependencyChecks();
    const ready = checks.database && checks.redis;

    res.status(ready ? 200 : 503);

    return { status: ready ? "ready" : "not_ready", checks };
  }

  @Public()
  @Get("metrics")
  @ApiExcludeEndpoint()
  async prometheus(
    @Headers(HttpHeader.Authorization) authorization: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const required = this.config.auth.metricsAuthToken;

    if (required) {
      const presented = extractBearer(authorization) ?? "";
      const a = createHash("sha256").update(presented).digest();
      const b = createHash("sha256").update(required).digest();

      if (!timingSafeEqual(a, b)) throw new AuthenticationError("Invalid metrics token");
    }

    await this.refreshQueueDepth();
    await this.refreshOrganizationGauges();
    this.ingress.refreshMetrics();
    const { contentType, body } = await this.metrics.render();

    res.setHeader("Content-Type", contentType);
    res.send(body);
  }

  @Get("status")
  @StaffOnly()
  @ApiBearerAuth()
  @ApiOperation({
    summary: "System status (PulseHook operators and platform administrators only: infrastructure detail)",
  })
  async status() {
    const checks = await this.dependencyChecks();
    const queue = await withTimeout(this.queue.depth(), 2_000, null);

    return {
      checks,
      queue,
      database: { driver: this.config.database.driver },
      elasticsearch: { enabled: this.config.observability.elasticsearch.enabled },
      ingress: this.ingress.snapshot(),
    };
  }

  private async dependencyChecks() {
    const [database, redis] = await Promise.all([
      withTimeout(this.storage.ping(), 2_000, false),
      withTimeout(
        this.redis
          .ping()
          .then((r) => r === "PONG")
          .catch(() => false),
        2_000,
        false,
      ),
    ]);

    return { database, redis };
  }

  private async refreshOrganizationGauges(): Promise<void> {
    if (Date.now() - this.organizationGaugesAt < ORGANIZATION_GAUGE_REFRESH_MS) return;

    this.organizationGaugesAt = Date.now();

    const orgs = await withTimeout(
      this.repo.countOrganizationsByStatus().catch(() => null),
      2_000,
      null,
    );

    if (!orgs) return;

    for (const [status, n] of Object.entries(orgs)) this.metrics.organizationsTotal.set({ status }, n);
  }

  private async refreshQueueDepth(): Promise<void> {
    const depth = await withTimeout(
      this.queue.depth().catch(() => null),
      2_000,
      null,
    );

    if (!depth) return;

    for (const [state, count] of Object.entries(depth)) this.metrics.queueDepth.set({ state }, count);
  }
}
