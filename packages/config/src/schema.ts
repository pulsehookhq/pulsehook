import {
  BYTES_PER_MIB,
  MS_PER_DAY,
  MS_PER_SECOND,
  MS_PER_MINUTE,
  SECONDS_PER_DAY,
  SECONDS_PER_HOUR,
  OperatorRole,
  EnvironmentType,
} from "@pulsehook/core";
import { isIP } from "node:net";
import { createHash } from "node:crypto";
import { z } from "zod";
import { resolveDatabaseDriver, type DatabaseDriver } from "./database-driver";
import { resolveFileSecrets } from "./file-secrets";

export class ConfigValidationError extends Error {
  constructor(
    message: string,
    public readonly issues: string[],
  ) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

const boolFromString = z
  .string()
  .optional()
  .transform((v) => v === "true" || v === "1");

const csvList = z
  .string()
  .optional()
  .default("")
  .transform((v) =>
    v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

/** base64-encoded 256-bit (32 byte) key */
const base64Key256 = z.string().refine(
  (v) => {
    try {
      return Buffer.from(v, "base64").length === 32;
    } catch {
      return false;
    }
  },
  { message: "must be a base64-encoded 32-byte (256-bit) key" },
);

const envSchema = z.object({
  NODE_ENV: z.enum([EnvironmentType.Development, "test", EnvironmentType.Production]).default("development"),
  SERVICE_NAME: z.string().default("pulsehook"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

  // --- HTTP ---
  PORT: z.coerce.number().int().positive().default(3000),
  CORS_ALLOWED_ORIGINS: csvList,
  /**
   * Which hops in front of the API may report the client's address in X-Forwarded-For (Express `trust proxy`):
   * empty (default) trusts none, a number trusts that many hops, otherwise a comma-separated list of IPs, CIDRs or
   * `loopback` / `linklocal` / `uniquelocal`. Set it to what sits in front of the API (a TLS proxy, the console).
   */
  TRUST_PROXY: z.string().optional().default(""),
  MAX_PAYLOAD_BYTES: z.coerce.number().int().positive().default(BYTES_PER_MIB), // 1 MiB

  // --- Native ingress (packages/ingress-cpp) ---
  /** native: the C++ addon owns the webhook listening socket (production path). node: Express route only (platforms without the addon). */
  INGRESS_MODE: z.enum(["native", "node"]).default("native"),
  INGRESS_HOST: z.string().min(1).default("0.0.0.0"),
  // 0 = ephemeral port (tests read the bound port back from the ingress service).
  INGRESS_PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  INGRESS_THREADS: z.coerce.number().int().min(1).max(64).default(1),
  /** auto probes io_uring and falls back to epoll when the kernel/seccomp forbids it. */
  INGRESS_IO_BACKEND: z.enum(["auto", "io_uring", "epoll"]).default("auto"),
  INGRESS_MAX_CONNECTIONS: z.coerce.number().int().positive().default(2048),
  INGRESS_MAX_INFLIGHT: z.coerce.number().int().positive().default(1024),
  INGRESS_MAX_REQUEST_LINE_BYTES: z.coerce.number().int().positive().default(8192),
  INGRESS_MAX_HEADER_BYTES: z.coerce.number().int().positive().default(16384),
  INGRESS_MAX_HEADERS: z.coerce.number().int().positive().max(1000).default(64),
  INGRESS_MAX_REQUESTS_PER_CONNECTION: z.coerce.number().int().positive().default(100),
  INGRESS_HEADER_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  INGRESS_BODY_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  INGRESS_KEEPALIVE_IDLE_MS: z.coerce.number().int().positive().default(5_000),
  INGRESS_RESPONSE_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  /** Upper bound on request-body bytes held in native memory at once; excess requests get 503 before the body is read. */
  INGRESS_BUFFER_BUDGET_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(64 * 1024 * 1024),
  // copy (default): V8 owns and accounts the body; the native buffer is freed at
  // handoff. external: zero-copy, but native memory is held until GC (ADR-005).
  INGRESS_BODY_MODE: z.enum(["external", "copy"]).default("copy"),

  // --- Database ---
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  /** Max connections in the driver's pool, per process. Left to library defaults before this was explicit. */
  DATABASE_POOL_SIZE: z.coerce.number().int().positive().default(10),

  // --- Redis ---
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),

  // --- Idempotency ---
  IDEMPOTENCY_TTL_SECONDS: z.coerce.number().int().positive().default(SECONDS_PER_DAY),

  // --- Admin auth ---
  ADMIN_API_KEY: z.string().min(32, "ADMIN_API_KEY must be at least 32 characters"),
  /** Optional scoped keys: {"<name>": {"keySha256": "<hex>", "role": "admin|operator|viewer", "tenants": "*" | ["tenantId", ...]}} */
  API_KEYS_JSON: z.string().optional().default("{}"),
  METRICS_AUTH_TOKEN: z
    .string()
    .optional()
    .transform((v) => (v === "" ? undefined : v))
    .pipe(z.string().min(16, "METRICS_AUTH_TOKEN must be at least 16 characters").optional()),
  /** Production only: knowingly serve /metrics without a token (for example behind a private scrape network). */
  METRICS_ALLOW_UNAUTHENTICATED: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),
  SWAGGER_ENABLED: z.string().optional(),
  SSE_TICKET_TTL_SECONDS: z.coerce.number().int().positive().max(300).default(60),

  // --- Encryption ---
  ENCRYPTION_KEY_ID_CURRENT: z.string().min(1),
  ENCRYPTION_KEY_CURRENT: base64Key256,
  /** JSON map of historical keyId -> base64 key, used for decrypt-only during rotation */
  ENCRYPTION_KEYS_JSON: z.string().optional().default("{}"),

  // --- Outbound delivery / SSRF ---
  DELIVERY_ALLOW_HTTP: boolFromString,
  DELIVERY_ALLOW_PRIVATE_NETWORK: boolFromString,
  DELIVERY_PRIVATE_NETWORK_ALLOWLIST: csvList,
  DELIVERY_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  DELIVERY_HEADERS_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  DELIVERY_TOTAL_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  DELIVERY_MAX_RESPONSE_BYTES: z.coerce.number().int().positive().default(BYTES_PER_MIB),
  DELIVERY_MAX_REDIRECTS: z.coerce.number().int().min(0).default(3),
  /** Reuse connections between deliveries to the same endpoint (ADR-024). Every request is still validated and IP-pinned. */
  /** How long an ingest keeps a webhook source and its encrypted secret in memory (0 turns the cache off). */
  SOURCE_CACHE_TTL_MS: z.coerce.number().int().min(0).max(MS_PER_MINUTE).default(5_000),
  SOURCE_CACHE_MAX_ENTRIES: z.coerce.number().int().min(1).max(1_000_000).default(10_000),
  DELIVERY_KEEP_ALIVE: z
    .string()
    .optional()
    .transform((v) => v === undefined || v === "true" || v === "1"),
  /** Connections kept per (endpoint, validated address). */
  DELIVERY_POOL_CONNECTIONS: z.coerce.number().int().min(1).max(32).default(4),
  /** Distinct (endpoint, address) pools kept open; the least recently used is closed beyond this. */
  DELIVERY_POOL_MAX_ORIGINS: z.coerce.number().int().min(1).max(10_000).default(256),

  // --- Retry / backoff ---
  RETRY_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  RETRY_BASE_DELAY_MS: z.coerce.number().int().positive().default(1_000),
  RETRY_MAX_DELAY_MS: z.coerce.number().int().positive().default(300_000),
  RETRY_JITTER_FACTOR: z.coerce.number().min(0).max(1).default(0.2),

  // --- Circuit breaker ---
  CB_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  CB_OPEN_DURATION_MS: z.coerce.number().int().positive().default(30_000),
  CB_HALF_OPEN_MAX_PROBES: z.coerce.number().int().positive().default(1),

  // --- Rate limiting ---
  RATE_LIMIT_INGEST_CAPACITY: z.coerce.number().int().positive().default(100),
  RATE_LIMIT_INGEST_REFILL_PER_SEC: z.coerce.number().positive().default(50),
  RATE_LIMIT_DELIVERY_CAPACITY: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_DELIVERY_REFILL_PER_SEC: z.coerce.number().positive().default(10),

  // --- Worker ---
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(10),
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(9464),
  WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(2_000),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().positive().default(50),

  // --- Observability ---
  METRICS_ENABLED: boolFromString,
  ELASTICSEARCH_ENABLED: boolFromString,
  ELASTICSEARCH_URL: z.string().optional(),

  // --- Organization policy (ADR-018) ---
  POLICY_CACHE_TTL_SECONDS: z.coerce.number().int().min(1).max(600).default(30),
  POLICY_MAX_TTL_SECONDS: z.coerce.number().int().min(60).max(SECONDS_PER_DAY).default(SECONDS_PER_HOUR),
  /** How often a delivery held by organization policy (e.g. suspension) is re-checked, and how long it may be held before dead-lettering. */
  DELIVERY_POLICY_RECHECK_MS: z.coerce.number().int().min(100).default(300_000),
  DELIVERY_POLICY_MAX_HOLD_MS: z.coerce.number().int().min(1_000).default(MS_PER_DAY),
});

export type RawEnv = Record<string, string | undefined>;

export interface ScopedApiKey {
  name: string;
  /** SHA-256 hex of the key; plaintext scoped keys are never held in config. */
  keySha256: string;
  role: OperatorRole;
  tenants: "*" | string[];
}

function isValidCidr(cidr: string): boolean {
  const [range, bits, extra] = cidr.split("/");

  if (extra !== undefined || !range || bits === undefined || !/^\d+$/.test(bits)) return false;

  const n = Number(bits);
  const family = isIP(range);

  return (family === 4 && n <= 32) || (family === 6 && n <= 128);
}

const TRUST_PROXY_KEYWORDS = new Set(["loopback", "linklocal", "uniquelocal"]);
const MAX_TRUSTED_HOPS = 10;

function parseTrustProxy(value: string): false | number | string[] {
  const v = value.trim();

  if (v === "" || v === "false") return false;

  if (v === "true") {
    throw new ConfigValidationError(
      "TRUST_PROXY=true would trust every hop, so any client could choose its own address; list the proxies instead",
      ["TRUST_PROXY must be a hop count or a list of addresses, CIDRs or loopback/linklocal/uniquelocal"],
    );
  }

  if (/^\d+$/.test(v)) {
    const hops = Number(v);

    if (hops > MAX_TRUSTED_HOPS) {
      throw new ConfigValidationError(`TRUST_PROXY allows at most ${MAX_TRUSTED_HOPS} hops`, [
        `TRUST_PROXY must be at most ${MAX_TRUSTED_HOPS}`,
      ]);
    }

    return hops === 0 ? false : hops;
  }

  const entries = v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const bad = entries.filter((e) => !TRUST_PROXY_KEYWORDS.has(e) && isIP(e) === 0 && !isValidCidr(e));

  if (bad.length > 0) {
    throw new ConfigValidationError(`Invalid TRUST_PROXY entries: ${bad.join(", ")}`, [
      "TRUST_PROXY entries must be IPs, CIDRs or loopback/linklocal/uniquelocal",
    ]);
  }

  return entries;
}

function parseScopedKeys(json: string): ScopedApiKey[] {
  let parsed: unknown;

  try {
    parsed = JSON.parse(json);
  } catch {
    throw new ConfigValidationError("API_KEYS_JSON must be valid JSON", ["API_KEYS_JSON is not valid JSON"]);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigValidationError("API_KEYS_JSON must be an object", ["API_KEYS_JSON must be an object map"]);
  }

  const entrySchema = z.object({
    keySha256: z.string().regex(/^[0-9a-f]{64}$/, "keySha256 must be 64 lowercase hex chars"),
    role: z.nativeEnum(OperatorRole),
    tenants: z.union([z.literal("*"), z.array(z.string().min(1)).min(1)]),
  });

  return Object.entries(parsed as Record<string, unknown>).map(([name, value]) => {
    const r = entrySchema.safeParse(value);

    if (!r.success) {
      const issues = r.error.issues.map((i) => `API_KEYS_JSON.${name}.${i.path.join(".")}: ${i.message}`);

      throw new ConfigValidationError(`Invalid API_KEYS_JSON entry "${name}"`, issues);
    }

    return { name, ...r.data };
  });
}

/** Helper for operators generating API_KEYS_JSON entries. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export type IngressMode = "native" | "node";

export type IngressIoBackend = "auto" | "io_uring" | "epoll";

export type IngressBodyMode = "external" | "copy";

export interface IngressConfig {
  mode: IngressMode;
  host: string;
  port: number;
  threads: number;
  ioBackend: IngressIoBackend;
  bodyMode: IngressBodyMode;
  limits: {
    maxConnections: number;
    maxInflight: number;
    maxRequestLineBytes: number;
    maxHeaderBytes: number;
    maxHeaders: number;
    maxBodyBytes: number;
    maxRequestsPerConnection: number;
    headerTimeoutMs: number;
    bodyTimeoutMs: number;
    keepAliveIdleMs: number;
    responseTimeoutMs: number;
    bufferBudgetBytes: number;
  };
}

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  serviceName: string;
  logLevel: string;
  http: {
    port: number;
    corsAllowedOrigins: string[];
    maxPayloadBytes: number;
    /** Express `trust proxy`: false (none), a hop count, or addresses, CIDRs and keywords. */
    trustProxy: false | number | string[];
  };
  ingress: IngressConfig;
  database: {
    url: string;
    driver: DatabaseDriver;
    poolSize: number;
  };
  redis: {
    url: string;
  };
  idempotency: {
    ttlSeconds: number;
  };
  auth: {
    adminApiKey: string;
    scopedKeys: ScopedApiKey[];
    metricsAuthToken: string | null;
    sseTicketTtlSeconds: number;
  };
  swaggerEnabled: boolean;
  encryption: {
    currentKeyId: string;
    currentKey: Buffer;
    historicalKeys: Map<string, Buffer>;
  };
  delivery: {
    allowInsecureHttp: boolean;
    allowPrivateNetwork: boolean;
    privateNetworkAllowlist: string[];
    connectTimeoutMs: number;
    headersTimeoutMs: number;
    totalTimeoutMs: number;
    maxResponseBytes: number;
    maxRedirects: number;
    keepAlive: boolean;
    poolConnectionsPerOrigin: number;
    poolMaxOrigins: number;
  };
  sourceCache: { ttlMs: number; maxEntries: number };
  retry: {
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
    jitterFactor: number;
  };
  circuitBreaker: {
    failureThreshold: number;
    openDurationMs: number;
    halfOpenMaxProbes: number;
  };
  rateLimit: {
    ingest: { capacity: number; refillPerSec: number };
    delivery: { capacity: number; refillPerSec: number };
  };
  worker: {
    concurrency: number;
    healthPort: number;
    shutdownTimeoutMs: number;
    outboxPollIntervalMs: number;
    outboxBatchSize: number;
  };
  observability: {
    metricsEnabled: boolean;
    elasticsearch: { enabled: boolean; url: string | null };
  };
  controlPlane: ControlPlaneSettings;
}

export interface ControlPlaneSettings {
  policy: { localTtlMs: number; maxTtlMs: number };
  delivery: { policyRecheckMs: number; policyMaxHoldMs: number };
}

function parseHistoricalKeys(json: string): Map<string, Buffer> {
  let parsed: unknown;

  try {
    parsed = JSON.parse(json);
  } catch {
    throw new ConfigValidationError("ENCRYPTION_KEYS_JSON must be valid JSON", [
      "ENCRYPTION_KEYS_JSON is not valid JSON",
    ]);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigValidationError("ENCRYPTION_KEYS_JSON must be a JSON object map", [
      "ENCRYPTION_KEYS_JSON must be an object of keyId -> base64 key",
    ]);
  }

  const map = new Map<string, Buffer>();

  for (const [keyId, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new ConfigValidationError(`ENCRYPTION_KEYS_JSON value for "${keyId}" must be a string`, [
        `ENCRYPTION_KEYS_JSON.${keyId} must be a base64 string`,
      ]);
    }

    const buf = Buffer.from(value, "base64");

    if (buf.length !== 32) {
      throw new ConfigValidationError(`ENCRYPTION_KEYS_JSON value for "${keyId}" must decode to 32 bytes`, [
        `ENCRYPTION_KEYS_JSON.${keyId} must be a base64-encoded 256-bit key`,
      ]);
    }

    map.set(keyId, buf);
  }

  return map;
}

/**
 * Parses and validates process environment into a typed AppConfig.
 * Fails fast (throws ConfigValidationError) on any missing/invalid/insecure value.
 * Never returns a partially-valid config or falls back to insecure defaults for
 * production-sensitive fields (DATABASE_URL, REDIS_URL, ADMIN_API_KEY, encryption keys).
 */
export function loadConfig(rawEnv: RawEnv = process.env): AppConfig {
  const env = resolveFileSecrets(rawEnv);
  const result = envSchema.safeParse(env);

  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);

    throw new ConfigValidationError(`Invalid configuration: ${issues.join("; ")}`, issues);
  }

  const parsed = result.data;

  let driver: DatabaseDriver;

  try {
    driver = resolveDatabaseDriver(parsed.DATABASE_URL);
  } catch (err) {
    throw new ConfigValidationError((err as Error).message, [(err as Error).message]);
  }

  if (parsed.NODE_ENV === "production" && parsed.DELIVERY_ALLOW_HTTP) {
    throw new ConfigValidationError(
      "DELIVERY_ALLOW_HTTP=true is not permitted when NODE_ENV=production (allows unencrypted webhook delivery)",
      ["DELIVERY_ALLOW_HTTP must be false in production"],
    );
  }

  if (parsed.NODE_ENV === "production" && parsed.DELIVERY_ALLOW_PRIVATE_NETWORK) {
    throw new ConfigValidationError(
      "DELIVERY_ALLOW_PRIVATE_NETWORK=true is not permitted when NODE_ENV=production (disables SSRF private-range blocking); use DELIVERY_PRIVATE_NETWORK_ALLOWLIST for specific internal CIDRs",
      ["DELIVERY_ALLOW_PRIVATE_NETWORK must be false in production"],
    );
  }

  const trustProxy = parseTrustProxy(parsed.TRUST_PROXY);
  const badCidrs = parsed.DELIVERY_PRIVATE_NETWORK_ALLOWLIST.filter((c) => !isValidCidr(c));

  if (badCidrs.length > 0) {
    throw new ConfigValidationError(`Invalid CIDR(s) in DELIVERY_PRIVATE_NETWORK_ALLOWLIST: ${badCidrs.join(", ")}`, [
      "DELIVERY_PRIVATE_NETWORK_ALLOWLIST entries must be CIDRs like 10.20.0.0/16",
    ]);
  }

  const scopedKeys = parseScopedKeys(parsed.API_KEYS_JSON);

  if (parsed.INGRESS_BUFFER_BUDGET_BYTES < parsed.MAX_PAYLOAD_BYTES) {
    throw new ConfigValidationError(
      "INGRESS_BUFFER_BUDGET_BYTES must be at least MAX_PAYLOAD_BYTES, or no maximum-size request could ever be buffered",
      ["INGRESS_BUFFER_BUDGET_BYTES < MAX_PAYLOAD_BYTES"],
    );
  }

  if (parsed.INGRESS_MODE === "native" && parsed.INGRESS_PORT === parsed.PORT) {
    throw new ConfigValidationError("INGRESS_PORT must differ from PORT (the management API listens on PORT)", [
      "INGRESS_PORT equals PORT",
    ]);
  }

  if (parsed.NODE_ENV === "production" && !parsed.METRICS_AUTH_TOKEN && !parsed.METRICS_ALLOW_UNAUTHENTICATED) {
    throw new ConfigValidationError(
      "In production /metrics needs METRICS_AUTH_TOKEN (or METRICS_ALLOW_UNAUTHENTICATED=true to knowingly serve it without one)",
      ["METRICS_AUTH_TOKEN is required in production unless METRICS_ALLOW_UNAUTHENTICATED=true"],
    );
  }

  const historicalKeys = parseHistoricalKeys(parsed.ENCRYPTION_KEYS_JSON);
  const currentKey = Buffer.from(parsed.ENCRYPTION_KEY_CURRENT, "base64");

  // The current key must also be resolvable as a "historical" key so that
  // decrypt-by-keyId works uniformly regardless of which key encrypted a given record.
  historicalKeys.set(parsed.ENCRYPTION_KEY_ID_CURRENT, currentKey);

  return {
    nodeEnv: parsed.NODE_ENV,
    serviceName: parsed.SERVICE_NAME,
    logLevel: parsed.LOG_LEVEL,
    http: {
      port: parsed.PORT,
      corsAllowedOrigins: parsed.CORS_ALLOWED_ORIGINS,
      maxPayloadBytes: parsed.MAX_PAYLOAD_BYTES,
      trustProxy,
    },
    ingress: {
      mode: parsed.INGRESS_MODE,
      host: parsed.INGRESS_HOST,
      port: parsed.INGRESS_PORT,
      threads: parsed.INGRESS_THREADS,
      ioBackend: parsed.INGRESS_IO_BACKEND,
      bodyMode: parsed.INGRESS_BODY_MODE,
      limits: {
        maxConnections: parsed.INGRESS_MAX_CONNECTIONS,
        maxInflight: parsed.INGRESS_MAX_INFLIGHT,
        maxRequestLineBytes: parsed.INGRESS_MAX_REQUEST_LINE_BYTES,
        maxHeaderBytes: parsed.INGRESS_MAX_HEADER_BYTES,
        maxHeaders: parsed.INGRESS_MAX_HEADERS,
        maxBodyBytes: parsed.MAX_PAYLOAD_BYTES,
        maxRequestsPerConnection: parsed.INGRESS_MAX_REQUESTS_PER_CONNECTION,
        headerTimeoutMs: parsed.INGRESS_HEADER_TIMEOUT_MS,
        bodyTimeoutMs: parsed.INGRESS_BODY_TIMEOUT_MS,
        keepAliveIdleMs: parsed.INGRESS_KEEPALIVE_IDLE_MS,
        responseTimeoutMs: parsed.INGRESS_RESPONSE_TIMEOUT_MS,
        bufferBudgetBytes: parsed.INGRESS_BUFFER_BUDGET_BYTES,
      },
    },
    database: {
      url: parsed.DATABASE_URL,
      driver,
      poolSize: parsed.DATABASE_POOL_SIZE,
    },
    redis: {
      url: parsed.REDIS_URL,
    },
    idempotency: {
      ttlSeconds: parsed.IDEMPOTENCY_TTL_SECONDS,
    },
    auth: {
      adminApiKey: parsed.ADMIN_API_KEY,
      scopedKeys,
      metricsAuthToken: parsed.METRICS_AUTH_TOKEN ?? null,
      sseTicketTtlSeconds: parsed.SSE_TICKET_TTL_SECONDS,
    },
    swaggerEnabled:
      parsed.SWAGGER_ENABLED !== undefined
        ? parsed.SWAGGER_ENABLED === "true" || parsed.SWAGGER_ENABLED === "1"
        : parsed.NODE_ENV !== "production",
    encryption: {
      currentKeyId: parsed.ENCRYPTION_KEY_ID_CURRENT,
      currentKey,
      historicalKeys,
    },
    delivery: {
      allowInsecureHttp: parsed.DELIVERY_ALLOW_HTTP,
      allowPrivateNetwork: parsed.DELIVERY_ALLOW_PRIVATE_NETWORK,
      privateNetworkAllowlist: parsed.DELIVERY_PRIVATE_NETWORK_ALLOWLIST,
      connectTimeoutMs: parsed.DELIVERY_CONNECT_TIMEOUT_MS,
      headersTimeoutMs: parsed.DELIVERY_HEADERS_TIMEOUT_MS,
      totalTimeoutMs: parsed.DELIVERY_TOTAL_TIMEOUT_MS,
      maxResponseBytes: parsed.DELIVERY_MAX_RESPONSE_BYTES,
      maxRedirects: parsed.DELIVERY_MAX_REDIRECTS,
      keepAlive: parsed.DELIVERY_KEEP_ALIVE,
      poolConnectionsPerOrigin: parsed.DELIVERY_POOL_CONNECTIONS,
      poolMaxOrigins: parsed.DELIVERY_POOL_MAX_ORIGINS,
    },
    sourceCache: { ttlMs: parsed.SOURCE_CACHE_TTL_MS, maxEntries: parsed.SOURCE_CACHE_MAX_ENTRIES },
    retry: {
      maxAttempts: parsed.RETRY_MAX_ATTEMPTS,
      baseDelayMs: parsed.RETRY_BASE_DELAY_MS,
      maxDelayMs: parsed.RETRY_MAX_DELAY_MS,
      jitterFactor: parsed.RETRY_JITTER_FACTOR,
    },
    circuitBreaker: {
      failureThreshold: parsed.CB_FAILURE_THRESHOLD,
      openDurationMs: parsed.CB_OPEN_DURATION_MS,
      halfOpenMaxProbes: parsed.CB_HALF_OPEN_MAX_PROBES,
    },
    rateLimit: {
      ingest: {
        capacity: parsed.RATE_LIMIT_INGEST_CAPACITY,
        refillPerSec: parsed.RATE_LIMIT_INGEST_REFILL_PER_SEC,
      },
      delivery: {
        capacity: parsed.RATE_LIMIT_DELIVERY_CAPACITY,
        refillPerSec: parsed.RATE_LIMIT_DELIVERY_REFILL_PER_SEC,
      },
    },
    worker: {
      concurrency: parsed.WORKER_CONCURRENCY,
      healthPort: parsed.WORKER_HEALTH_PORT,
      shutdownTimeoutMs: parsed.WORKER_SHUTDOWN_TIMEOUT_MS,
      outboxPollIntervalMs: parsed.OUTBOX_POLL_INTERVAL_MS,
      outboxBatchSize: parsed.OUTBOX_BATCH_SIZE,
    },
    observability: {
      metricsEnabled: parsed.METRICS_ENABLED,
      elasticsearch: {
        enabled: parsed.ELASTICSEARCH_ENABLED,
        url: parsed.ELASTICSEARCH_URL ?? null,
      },
    },
    controlPlane: {
      policy: {
        localTtlMs: parsed.POLICY_CACHE_TTL_SECONDS * MS_PER_SECOND,
        maxTtlMs: parsed.POLICY_MAX_TTL_SECONDS * MS_PER_SECOND,
      },
      delivery: {
        policyRecheckMs: parsed.DELIVERY_POLICY_RECHECK_MS,
        policyMaxHoldMs: parsed.DELIVERY_POLICY_MAX_HOLD_MS,
      },
    },
  };
}
