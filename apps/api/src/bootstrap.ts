import "reflect-metadata";
import { ValidationPipe, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type { AppConfig } from "@pulsehook/config";
import type { Logger, PulseHookMetrics } from "@pulsehook/observability";
import { AppModule } from "./app.module";
import { requestContextMiddleware } from "./common/http/request-context";
import type { InfrastructureOverrides } from "./infrastructure/infrastructure.module";
import { LOGGER, METRICS } from "./tokens";

export const API_PREFIX = "api/v1";
const INGEST_PATH = `/${API_PREFIX}/webhooks/ingest`;
const MANAGEMENT_JSON_LIMIT = "256kb";

/**
 * Builds the fully configured Nest application without listening, so tests
 * exercise the exact same middleware stack as production.
 */
export async function createApiApp(
  config: AppConfig,
  overrides: InfrastructureOverrides = {},
): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config, overrides), {
    // Nest's default parsers would consume the stream before we can read the
    // raw bytes; signatures must be computed over exactly what was received.
    bodyParser: false,
    logger: config.nodeEnv === "development" ? ["error", "warn", "log"] : ["error", "warn"],
    abortOnError: false,
  });

  const logger = app.get<Logger>(LOGGER);
  const metrics = app.get<PulseHookMetrics>(METRICS);

  app.disable("x-powered-by");
  // Off unless TRUST_PROXY names the hops in front of the API; then req.ip is the client they report.
  app.set("trust proxy", config.http.trustProxy);

  const strictHelmet = helmet();
  // Swagger UI needs inline scripts/styles; relax CSP for the docs route only.
  const docsHelmet = helmet({ contentSecurityPolicy: false });

  app.use((req: Request, res: Response, next: NextFunction) =>
    req.path.startsWith(`/${API_PREFIX}/docs`) ? docsHelmet(req, res, next) : strictHelmet(req, res, next),
  );

  app.use(requestContextMiddleware(logger, metrics));

  // Raw body, size-capped, ONLY for webhook ingestion (spec §6, §19), and only
  // when Express serves ingestion at all. With the native ingress the route is
  // not mounted, so the management port must not buffer webhook-sized bodies.
  if (config.ingress.mode === "node") {
    app.use(INGEST_PATH, express.raw({ type: () => true, limit: config.http.maxPayloadBytes }));
  }

  // Routes an edition verifies over the exact raw bytes (a provider's signed
  // webhook, for one): a separate trust boundary from customer webhooks, on
  // the management port, each with its own small limit.
  for (const route of overrides.edition?.rawBodyRoutes ?? []) {
    app.use(`/${API_PREFIX}/${route.path}`, express.raw({ type: () => true, limit: route.limitBytes }));
  }

  // Small JSON bodies for management APIs.
  app.use(express.json({ limit: MANAGEMENT_JSON_LIMIT }));

  app.enableCors(
    config.http.corsAllowedOrigins.length > 0
      ? {
          origin: config.http.corsAllowedOrigins,
          methods: ["GET", "POST", "PATCH", "DELETE"],
          allowedHeaders: ["Authorization", "Content-Type", "Idempotency-Key", "X-Request-Id"],
          exposedHeaders: ["X-Request-Id", "Retry-After"],
          credentials: false,
          maxAge: 600,
        }
      : { origin: false },
  );

  app.setGlobalPrefix(API_PREFIX, { exclude: ["health", "ready", "metrics"] });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      disableErrorMessages: false,
      validationError: { target: false, value: false },
    }),
  );

  if (config.swaggerEnabled) {
    const doc = new DocumentBuilder()
      .setTitle("PulseHook API")
      .setDescription(
        "Webhook & event gateway. Webhook ingress (/webhooks/ingest, port 8080) is authenticated by provider " +
          "signature. Everything else requires `Authorization: Bearer <token>`: a customer API key (phk_…) or an operator " +
          "key. Organization routes are authorized per permission (key scopes). Delivery semantics: at-least-once.",
      )
      .setVersion("1.0")
      .addBearerAuth()
      .build();

    SwaggerModule.setup(`${API_PREFIX}/docs`, app, SwaggerModule.createDocument(app, doc));
  }

  return app;
}
