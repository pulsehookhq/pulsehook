import { execFileSync } from "node:child_process";
import path from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";

export interface TestInfra {
  databaseUrl: string;
  redisUrl: string;
  stop(): Promise<void>;
}

const REPO_ROOT = path.resolve(__dirname, "../../..");

/**
 * Applies the gateway's committed Prisma migrations to an empty PostgreSQL
 * database, exactly as a deployment's migrate step does. For suites in this
 * repository and in an extension's (which should not reach into the gateway's
 * tree by path).
 */
export function migrateGatewayDatabase(databaseUrl: string): void {
  execFileSync(
    "pnpm",
    ["exec", "prisma", "migrate", "deploy", "--schema", path.join(REPO_ROOT, "prisma/postgres/schema.prisma")],
    {
      cwd: path.join(REPO_ROOT, "packages/storage"),
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: "pipe",
    },
  );
}

/**
 * Real, ephemeral PostgreSQL + Redis for integration/E2E suites (spec §24:
 * no mocks at infrastructure boundaries). Applies the committed Prisma
 * migrations, exactly as a deployment would.
 */
export async function startPostgresRedis(): Promise<TestInfra> {
  const [pg, redis]: [StartedPostgreSqlContainer, StartedRedisContainer] = await Promise.all([
    new PostgreSqlContainer("postgres:16-alpine").start(),
    new RedisContainer("redis:7-alpine").start(),
  ]);

  const databaseUrl = pg.getConnectionUri();

  migrateGatewayDatabase(databaseUrl);

  return {
    databaseUrl,
    redisUrl: redis.getConnectionUrl(),
    stop: async () => {
      await Promise.all([pg.stop(), redis.stop()]);
    },
  };
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined | null | false>,
  { timeoutMs = 20_000, intervalMs = 100, description = "condition" } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;

  for (;;) {
    try {
      const value = await probe();

      if (value) return value;
    } catch (err) {
      last = err;
    }

    if (Date.now() > deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${description}${last ? `: ${(last as Error).message}` : ""}`,
      );
    }

    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
