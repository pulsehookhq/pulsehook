import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveFileSecrets } from "./file-secrets";
import { loadConfig, ConfigValidationError, sha256Hex } from "./schema";

const validEnv = {
  NODE_ENV: "development",
  DATABASE_URL: "postgresql://user:pass@localhost:5432/pulsehook",
  REDIS_URL: "redis://localhost:6379",
  ADMIN_API_KEY: "a".repeat(40),
  ENCRYPTION_KEY_ID_CURRENT: "key-1",
  ENCRYPTION_KEY_CURRENT: Buffer.alloc(32, 7).toString("base64"),
};

describe("loadConfig", () => {
  it("parses a valid environment", () => {
    const config = loadConfig(validEnv);

    expect(config.database.driver).toBe("postgresql");
    expect(config.encryption.currentKeyId).toBe("key-1");
    expect(config.encryption.currentKey.length).toBe(32);
    expect(config.encryption.historicalKeys.get("key-1")?.length).toBe(32);
  });

  it("applies documented defaults", () => {
    const config = loadConfig(validEnv);

    expect(config.http.port).toBe(3000);
    expect(config.retry.maxAttempts).toBe(8);
    expect(config.circuitBreaker.failureThreshold).toBe(5);
    expect(config.delivery.allowInsecureHttp).toBe(false);
  });

  it("throws ConfigValidationError when DATABASE_URL is missing", () => {
    const { DATABASE_URL: _drop, ...rest } = validEnv;

    expect(() => loadConfig(rest)).toThrow(ConfigValidationError);
  });

  it("throws ConfigValidationError for unsupported DATABASE_URL scheme", () => {
    expect(() => loadConfig({ ...validEnv, DATABASE_URL: "mysql://localhost/db" })).toThrow(ConfigValidationError);
  });

  it("throws ConfigValidationError when ADMIN_API_KEY is too short", () => {
    expect(() => loadConfig({ ...validEnv, ADMIN_API_KEY: "short" })).toThrow(ConfigValidationError);
  });

  it("throws ConfigValidationError when encryption key is not 32 bytes", () => {
    expect(() => loadConfig({ ...validEnv, ENCRYPTION_KEY_CURRENT: Buffer.alloc(16).toString("base64") })).toThrow(
      ConfigValidationError,
    );
  });

  it("rejects DELIVERY_ALLOW_HTTP=true in production", () => {
    expect(() => loadConfig({ ...validEnv, NODE_ENV: "production", DELIVERY_ALLOW_HTTP: "true" })).toThrow(
      ConfigValidationError,
    );
  });

  it("allows DELIVERY_ALLOW_HTTP=true outside production", () => {
    const config = loadConfig({ ...validEnv, NODE_ENV: "development", DELIVERY_ALLOW_HTTP: "true" });

    expect(config.delivery.allowInsecureHttp).toBe(true);
  });

  it("parses ENCRYPTION_KEYS_JSON historical keys", () => {
    const oldKey = Buffer.alloc(32, 1).toString("base64");

    const config = loadConfig({
      ...validEnv,
      ENCRYPTION_KEYS_JSON: JSON.stringify({ "key-0": oldKey }),
    });

    expect(config.encryption.historicalKeys.get("key-0")?.equals(Buffer.alloc(32, 1))).toBe(true);
    // current key is always present too
    expect(config.encryption.historicalKeys.has("key-1")).toBe(true);
  });

  it("throws when ENCRYPTION_KEYS_JSON is invalid JSON", () => {
    expect(() => loadConfig({ ...validEnv, ENCRYPTION_KEYS_JSON: "not-json" })).toThrow(ConfigValidationError);
  });

  it("resolves mongodb driver for mongodb:// URLs", () => {
    const config = loadConfig({ ...validEnv, DATABASE_URL: "mongodb://localhost:27017/pulsehook" });

    expect(config.database.driver).toBe("mongodb");
  });

  it("rejects DELIVERY_ALLOW_PRIVATE_NETWORK=true in production", () => {
    expect(() => loadConfig({ ...validEnv, NODE_ENV: "production", DELIVERY_ALLOW_PRIVATE_NETWORK: "true" })).toThrow(
      ConfigValidationError,
    );
  });

  it("accepts an operator private-network allowlist in production", () => {
    const config = loadConfig({
      ...validEnv,
      NODE_ENV: "production",
      METRICS_AUTH_TOKEN: "m".repeat(20),
      DELIVERY_PRIVATE_NETWORK_ALLOWLIST: "10.20.0.0/16, fd12::/16",
    });

    expect(config.delivery.privateNetworkAllowlist).toEqual(["10.20.0.0/16", "fd12::/16"]);
    expect(config.delivery.allowPrivateNetwork).toBe(false);
  });

  it("rejects malformed allowlist CIDRs", () => {
    for (const bad of ["10.0.0.0", "10.0.0.0/40", "not-a-cidr/8"]) {
      expect(() => loadConfig({ ...validEnv, DELIVERY_PRIVATE_NETWORK_ALLOWLIST: bad })).toThrow(ConfigValidationError);
    }
  });

  it("parses scoped API keys and validates their shape", () => {
    const config = loadConfig({
      ...validEnv,
      API_KEYS_JSON: JSON.stringify({
        support: { keySha256: sha256Hex("support-key-value-0123456789"), role: "viewer", tenants: ["t1"] },
      }),
    });

    expect(config.auth.scopedKeys).toEqual([
      { name: "support", keySha256: sha256Hex("support-key-value-0123456789"), role: "viewer", tenants: ["t1"] },
    ]);

    expect(() =>
      loadConfig({
        ...validEnv,
        API_KEYS_JSON: JSON.stringify({ bad: { keySha256: "xyz", role: "root", tenants: "*" } }),
      }),
    ).toThrow(ConfigValidationError);
  });

  it("disables Swagger by default in production and enables it in development", () => {
    const prod = { ...validEnv, NODE_ENV: "production", METRICS_AUTH_TOKEN: "m".repeat(20) };

    expect(loadConfig(prod).swaggerEnabled).toBe(false);
    expect(loadConfig({ ...validEnv, NODE_ENV: "development" }).swaggerEnabled).toBe(true);
    expect(loadConfig({ ...prod, SWAGGER_ENABLED: "true" }).swaggerEnabled).toBe(true);
  });

  it("no configuration issue ever contains the DATABASE_URL", () => {
    const url = "postgresql://user:pa/ss-TOPSECRET@db:5432/x";

    try {
      loadConfig({ ...validEnv, DATABASE_URL: url });

      throw new Error("expected a throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigValidationError);
      const e = err as ConfigValidationError;

      expect(JSON.stringify([e.message, e.issues])).not.toContain("TOPSECRET");
    }
  });

  describe("trusted proxies", () => {
    it("trusts no hop by default, a hop count, or a list of addresses, CIDRs and keywords", () => {
      expect(loadConfig(validEnv).http.trustProxy).toBe(false);
      expect(loadConfig({ ...validEnv, TRUST_PROXY: "0" }).http.trustProxy).toBe(false);
      expect(loadConfig({ ...validEnv, TRUST_PROXY: "2" }).http.trustProxy).toBe(2);

      expect(loadConfig({ ...validEnv, TRUST_PROXY: "loopback, 10.0.0.0/8, 192.0.2.1" }).http.trustProxy).toEqual([
        "loopback",
        "10.0.0.0/8",
        "192.0.2.1",
      ]);
    });

    it("refuses trusting every hop, too many hops and unknown entries", () => {
      expect(() => loadConfig({ ...validEnv, TRUST_PROXY: "true" })).toThrow(/every hop/);
      expect(() => loadConfig({ ...validEnv, TRUST_PROXY: "11" })).toThrow(/at most 10/);
      expect(() => loadConfig({ ...validEnv, TRUST_PROXY: "loopback, proxy.internal" })).toThrow(/proxy.internal/);
    });
  });

  describe("organization policy settings", () => {
    it("defaults to a 30 s local policy cache, a one-hour ceiling and day-long delivery holds", () => {
      expect(loadConfig(validEnv).controlPlane).toEqual({
        policy: { localTtlMs: 30_000, maxTtlMs: 3_600_000 },
        delivery: { policyRecheckMs: 300_000, policyMaxHoldMs: 86_400_000 },
      });
    });
  });

  describe("secrets from files", () => {
    it("reads <NAME>_FILE, trims one trailing newline, and prefers neither ambiguity nor silence", () => {
      const files: Record<string, string> = {
        "/run/secrets/admin": `${"a".repeat(40)}\n`,
        "/run/secrets/empty": "\n",
      };

      const read = (p: string) => {
        const v = files[p];

        if (v === undefined) throw new Error("ENOENT");

        return v;
      };

      const { ADMIN_API_KEY: _drop, ...rest } = validEnv;
      const out = resolveFileSecrets({ ...rest, ADMIN_API_KEY_FILE: "/run/secrets/admin" }, read);

      expect(out.ADMIN_API_KEY).toBe("a".repeat(40));
      expect(out.ADMIN_API_KEY_FILE).toBeUndefined();

      expect(() => resolveFileSecrets({ ...validEnv, ADMIN_API_KEY_FILE: "/run/secrets/admin" }, read)).toThrow(
        /either ADMIN_API_KEY or ADMIN_API_KEY_FILE/,
      );

      expect(() => resolveFileSecrets({ ...rest, ADMIN_API_KEY_FILE: "/run/secrets/missing" }, read)).toThrow(
        /cannot be read/,
      );

      expect(() => resolveFileSecrets({ ...rest, ADMIN_API_KEY_FILE: "/run/secrets/empty" }, read)).toThrow(/empty/);
      // Only the listed settings are file-backed, and an unset *_FILE changes nothing.
      expect(resolveFileSecrets({ ...validEnv, LOG_LEVEL_FILE: "/x" }, read).LOG_LEVEL_FILE).toBe("/x");
      expect(resolveFileSecrets(validEnv, read)).toEqual(validEnv);
    });

    it("loadConfig reads a real file, and never echoes the secret in an error", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "ph-secret-"));
      const file = path.join(dir, "admin");

      writeFileSync(file, `${"b".repeat(48)}\n`);
      const { ADMIN_API_KEY: _drop, ...rest } = validEnv;

      expect(loadConfig({ ...rest, ADMIN_API_KEY_FILE: file }).auth.adminApiKey).toBe("b".repeat(48));
      const short = path.join(dir, "short");

      writeFileSync(short, "too-short");

      try {
        loadConfig({ ...rest, ADMIN_API_KEY_FILE: short });

        throw new Error("expected a validation error");
      } catch (err) {
        expect((err as Error).message).toContain("ADMIN_API_KEY");
        expect((err as Error).message).not.toContain("too-short");
      }
    });
  });

  describe("metrics exposure", () => {
    it("is free in development, and in production needs a token or an explicit acknowledgement", () => {
      expect(loadConfig(validEnv).auth.metricsAuthToken).toBeNull();
      const prod = { ...validEnv, NODE_ENV: "production" };

      expect(() => loadConfig(prod)).toThrow(/METRICS_AUTH_TOKEN/);
      expect(loadConfig({ ...prod, METRICS_AUTH_TOKEN: "m".repeat(20) }).auth.metricsAuthToken).toBe("m".repeat(20));
      expect(loadConfig({ ...prod, METRICS_ALLOW_UNAUTHENTICATED: "true" }).auth.metricsAuthToken).toBeNull();
      // docker-compose passes unset variables as empty strings.
      expect(() => loadConfig({ ...prod, METRICS_AUTH_TOKEN: "" })).toThrow(/METRICS_AUTH_TOKEN/);
      expect(() => loadConfig({ ...validEnv, METRICS_AUTH_TOKEN: "short" })).toThrow(/at least 16/);
    });
  });

  describe("delivery keep-alive", () => {
    it("is on by default with bounded pools, and can be turned off", () => {
      expect(loadConfig(validEnv).delivery).toMatchObject({
        keepAlive: true,
        poolConnectionsPerOrigin: 4,
        poolMaxOrigins: 256,
      });

      expect(loadConfig({ ...validEnv, DELIVERY_KEEP_ALIVE: "false" }).delivery.keepAlive).toBe(false);
      expect(() => loadConfig({ ...validEnv, DELIVERY_POOL_CONNECTIONS: "0" })).toThrow();
      expect(() => loadConfig({ ...validEnv, DELIVERY_POOL_MAX_ORIGINS: "100000" })).toThrow();
    });
  });

  describe("native ingress settings", () => {
    it("defaults to the native io_uring/epoll ingress on port 8080 with body limits tied to MAX_PAYLOAD_BYTES", () => {
      const config = loadConfig({ ...validEnv, MAX_PAYLOAD_BYTES: "2048" });

      expect(config.ingress).toMatchObject({
        mode: "native",
        port: 8080,
        threads: 1,
        ioBackend: "auto",
        bodyMode: "copy",
      });

      expect(config.ingress.limits.maxBodyBytes).toBe(2048);
      expect(config.ingress.limits.bufferBudgetBytes).toBe(64 * 1024 * 1024);
    });

    it("rejects a buffer budget smaller than one maximum payload", () => {
      expect(() =>
        loadConfig({ ...validEnv, MAX_PAYLOAD_BYTES: "1000000", INGRESS_BUFFER_BUDGET_BYTES: "999999" }),
      ).toThrow(ConfigValidationError);
    });

    it("rejects an ingress port that collides with the management port", () => {
      expect(() => loadConfig({ ...validEnv, PORT: "3000", INGRESS_PORT: "3000" })).toThrow(ConfigValidationError);

      expect(loadConfig({ ...validEnv, PORT: "3000", INGRESS_PORT: "3000", INGRESS_MODE: "node" }).ingress.mode).toBe(
        "node",
      );
    });

    it("rejects unknown backends, modes and out-of-range thread counts", () => {
      expect(() => loadConfig({ ...validEnv, INGRESS_IO_BACKEND: "kqueue" })).toThrow(ConfigValidationError);
      expect(() => loadConfig({ ...validEnv, INGRESS_MODE: "hybrid" })).toThrow(ConfigValidationError);
      expect(() => loadConfig({ ...validEnv, INGRESS_THREADS: "0" })).toThrow(ConfigValidationError);
      expect(() => loadConfig({ ...validEnv, INGRESS_THREADS: "65" })).toThrow(ConfigValidationError);
    });
  });
});
