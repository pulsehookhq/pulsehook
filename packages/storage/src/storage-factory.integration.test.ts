import { execFileSync } from "node:child_process";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { MongoDBContainer, type StartedMongoDBContainer } from "@testcontainers/mongodb";
import { resolveDatabaseDriver, UnsupportedDatabaseSchemeError } from "@pulsehook/config";
import { ConfigurationError, type DatabaseDriver } from "@pulsehook/core";
import { createStorageRepository } from "./storage-factory";
import { PostgresStorageRepository } from "./postgres/postgres-storage-repository";
import { MongoStorageRepository } from "./mongo/mongo-storage-repository";

/**
 * Dynamic database selection (spec §4.4): the same bootstrap path the apps use —
 * DATABASE_URL → @pulsehook/config scheme resolution → createStorageRepository →
 * connect() — against real PostgreSQL and MongoDB containers.
 */
function bootstrap(url: string) {
  return createStorageRepository({ url, driver: resolveDatabaseDriver(url) });
}

describe("createStorageRepository (Testcontainers)", () => {
  let pg: StartedPostgreSqlContainer;
  let mongo: StartedMongoDBContainer;

  beforeAll(async () => {
    [pg, mongo] = await Promise.all([
      new PostgreSqlContainer("postgres:16-alpine").start(),
      new MongoDBContainer("mongo:7").start(),
    ]);

    execFileSync(
      "pnpm",
      [
        "exec",
        "prisma",
        "migrate",
        "deploy",
        "--schema",
        path.resolve(__dirname, "../../../prisma/postgres/schema.prisma"),
      ],
      {
        cwd: path.resolve(__dirname, ".."),
        env: { ...process.env, DATABASE_URL: pg.getConnectionUri() },
        stdio: "pipe",
      },
    );
  }, 180_000);

  afterAll(async () => {
    await Promise.all([pg?.stop(), mongo?.stop()]);
  });

  it("postgresql:// binds and connects the PostgreSQL adapter", async () => {
    const repo = bootstrap(pg.getConnectionUri());

    expect(repo).toBeInstanceOf(PostgresStorageRepository);
    await repo.connect();
    expect(await repo.ping()).toBe(true);
    await repo.disconnect();
  });

  it("postgres:// (short scheme) also binds the PostgreSQL adapter", () => {
    expect(bootstrap(pg.getConnectionUri().replace(/^postgresql:/, "postgres:"))).toBeInstanceOf(
      PostgresStorageRepository,
    );
  });

  it("mongodb:// binds and connects the MongoDB adapter", async () => {
    const repo = bootstrap(`${mongo.getConnectionString()}/pulsehook_factory?directConnection=true`);

    expect(repo).toBeInstanceOf(MongoStorageRepository);
    await repo.connect();
    expect(await repo.ping()).toBe(true);
    await repo.disconnect();
  });

  it("mongodb+srv:// resolves to the MongoDB adapter (resolution only; no SRV DNS in tests)", () => {
    expect(bootstrap("mongodb+srv://cluster0.example.mongodb.net/pulsehook")).toBeInstanceOf(MongoStorageRepository);
  });

  it("an unsupported scheme fails during bootstrap, before any adapter is constructed", () => {
    expect(() => bootstrap("mysql://localhost:3306/pulsehook")).toThrow(UnsupportedDatabaseSchemeError);
  });

  it("an unsupported driver value is rejected by the factory itself", () => {
    expect(() => createStorageRepository({ url: "x://y", driver: "sqlite" as DatabaseDriver })).toThrow(
      ConfigurationError,
    );
  });
});
