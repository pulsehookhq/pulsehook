import { execFileSync } from "node:child_process";
import path from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { runStorageContract } from "../contract/storage-contract";
import { runControlPlaneContract } from "../contract/control-plane-contract";
import { PostgresStorageRepository } from "./postgres-storage-repository";
import { PostgresControlPlaneRepository } from "./postgres-control-plane-repository";

/**
 * Real PostgreSQL via Testcontainers — no mocks (spec §24.2). Applies the
 * actual committed migrations (prisma/postgres/migrations) rather than
 * `db push`, so this suite also proves the migration files themselves are
 * valid and match the schema the adapter was generated from.
 */
async function startMigratedPostgres() {
  const container = await new PostgreSqlContainer("postgres:16-alpine").start();
  const databaseUrl = container.getConnectionUri();

  const schemaPath = path.resolve(__dirname, "../../../../prisma/postgres/schema.prisma");

  execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy", "--schema", schemaPath], {
    cwd: path.resolve(__dirname, ".."),
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: "pipe",
  });

  const repo = new PostgresStorageRepository(databaseUrl);

  await repo.connect();

  return {
    repo,
    teardown: async () => {
      await repo.disconnect();
      await container.stop();
    },
  };
}

runStorageContract("PostgreSQL (Prisma)", startMigratedPostgres);

runControlPlaneContract("PostgreSQL (Prisma)", async () => {
  const { repo, teardown } = await startMigratedPostgres();

  return { repo, cp: new PostgresControlPlaneRepository(repo.client), teardown };
});
