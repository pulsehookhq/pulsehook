import { execFileSync } from "node:child_process";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { MongoDBContainer, type StartedMongoDBContainer } from "@testcontainers/mongodb";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { loadConfig } from "@pulsehook/config";
import { StorageRepository } from "@pulsehook/core";
import { createLogger, PulseHookMetrics } from "@pulsehook/observability";
import { MongoStorageRepository, PostgresStorageRepository } from "@pulsehook/storage";
// The compiled entry point is used on purpose: Nest DI resolves constructor
// parameters from decorator metadata that tsc emits (emitDecoratorMetadata)
// but vitest's esbuild transform does not. The E2E suites do the same.
import { createApiApp } from "../../dist/bootstrap";

/**
 * Brief §13: prove that DATABASE_URL changes the *NestJS dependency binding*,
 * not just the factory's return type. Boots the real application module
 * against real containers and inspects what Nest injected for the
 * StorageRepository token.
 */
describe("DATABASE_URL selects the StorageRepository bound in the Nest container", () => {
  let pg: StartedPostgreSqlContainer;
  let mongo: StartedMongoDBContainer;
  let redis: StartedRedisContainer;

  const baseEnv = () => ({
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    REDIS_URL: redis.getConnectionUrl(),
    ADMIN_API_KEY: randomBytes(24).toString("hex"),
    ENCRYPTION_KEY_ID_CURRENT: "k1",
    ENCRYPTION_KEY_CURRENT: randomBytes(32).toString("base64"),
    // The binding under test is storage; keep the Express-only ingress so
    // this suite does not also need the native addon built.
    INGRESS_MODE: "node",
  });

  const quiet = () => ({
    logger: createLogger({
      service: "binding-test",
      environment: "test",
      level: "silent",
      destination: new Writable({ write: (_c, _e, cb) => cb() }),
    }),
    metrics: new PulseHookMetrics("binding-test", { collectDefaults: false }),
  });

  beforeAll(async () => {
    [pg, mongo, redis] = await Promise.all([
      new PostgreSqlContainer("postgres:16-alpine").start(),
      new MongoDBContainer("mongo:7").start(),
      new RedisContainer("redis:7-alpine").start(),
    ]);

    execFileSync(
      "pnpm",
      [
        "exec",
        "prisma",
        "migrate",
        "deploy",
        "--schema",
        path.resolve(__dirname, "../../../../prisma/postgres/schema.prisma"),
      ],
      {
        cwd: path.resolve(__dirname, "../../../../packages/storage"),
        env: { ...process.env, DATABASE_URL: pg.getConnectionUri() },
        stdio: "pipe",
      },
    );
  }, 240_000);

  afterAll(async () => {
    await Promise.all([pg?.stop(), mongo?.stop(), redis?.stop()]);
  });

  it("postgresql:// binds PostgresStorageRepository and the app reports ready", async () => {
    const app = await createApiApp(loadConfig({ ...baseEnv(), DATABASE_URL: pg.getConnectionUri() }), quiet());

    try {
      const repo = app.get(StorageRepository);

      expect(repo).toBeInstanceOf(PostgresStorageRepository);
      expect(repo).not.toBeInstanceOf(MongoStorageRepository);
      expect(await repo.ping()).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("mongodb:// binds MongoStorageRepository and the app reports ready", async () => {
    const url = `${mongo.getConnectionString()}/pulsehook_binding?directConnection=true`;
    const app = await createApiApp(loadConfig({ ...baseEnv(), DATABASE_URL: url }), quiet());

    try {
      const repo = app.get(StorageRepository);

      expect(repo).toBeInstanceOf(MongoStorageRepository);
      expect(await repo.ping()).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("an unsupported scheme fails configuration before any module is constructed", () => {
    expect(() => loadConfig({ ...baseEnv(), DATABASE_URL: "mysql://localhost:3306/pulsehook" })).toThrow(
      /Unsupported DATABASE_URL scheme/,
    );
  });

  it("a missing DATABASE_URL fails configuration", () => {
    expect(() => loadConfig(baseEnv())).toThrow(/DATABASE_URL/);
  });
});
