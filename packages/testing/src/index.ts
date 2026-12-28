import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { loadConfig, type AppConfig, type RawEnv } from "@pulsehook/config";
import { signHmacSha256Hex } from "@pulsehook/crypto-rust";

export { migrateGatewayDatabase, startPostgresRedis, waitFor, type TestInfra } from "./infra";

export { DownstreamServer, type ScriptedResponse, type ReceivedRequest } from "./downstream";

export interface TestSecrets {
  adminApiKey: string;
  encryptionKeyBase64: string;
}

export function generateTestSecrets(): TestSecrets {
  return {
    adminApiKey: `test-admin-${randomBytes(24).toString("hex")}`,
    encryptionKeyBase64: randomBytes(32).toString("base64"),
  };
}

/** Builds a real, validated AppConfig through the same loader production uses. */
export function buildTestConfig(opts: {
  databaseUrl: string;
  redisUrl: string;
  secrets: TestSecrets;
  env?: RawEnv;
}): AppConfig {
  return loadConfig({
    NODE_ENV: "test",
    LOG_LEVEL: "info",
    DATABASE_URL: opts.databaseUrl,
    REDIS_URL: opts.redisUrl,
    ADMIN_API_KEY: opts.secrets.adminApiKey,
    ENCRYPTION_KEY_ID_CURRENT: "test-key-1",
    ENCRYPTION_KEY_CURRENT: opts.secrets.encryptionKeyBase64,
    ...opts.env,
  });
}

/** Signs a body the way the "generic" provider expects (X-PulseHook-Signature: sha256=<hex>). */
export async function signGeneric(secret: string, body: Buffer): Promise<string> {
  return `sha256=${await signHmacSha256Hex(Buffer.from(secret, "utf8"), body)}`;
}

/** In-memory pino destination so suites can assert on structured logs (and on what must never appear in them). */
export class LogCapture extends Writable {
  readonly lines: string[] = [];

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.lines.push(...chunk.toString("utf8").split("\n").filter(Boolean));
    cb();
  }

  parsed(): Array<Record<string, unknown>> {
    return this.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  text(): string {
    return this.lines.join("\n");
  }
}
