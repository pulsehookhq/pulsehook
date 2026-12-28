import { createHash, randomBytes } from "node:crypto";
import { InfrastructureError, MS_PER_SECOND } from "@pulsehook/core";
import type { Redis } from "./redis";
import { RedisNamespace } from "./redis-keys";

export interface UserSession {
  userId: string;
  createdAt: string;
  expiresAt: string;
}

/** Prefix that tells the auth guard a bearer token is a user session (customer API keys use `phk_`). */
export const SESSION_TOKEN_PREFIX = "phs_";

/**
 * User sessions for the management API (ADR-019). The token is 256 random
 * bits shown once to the client; Redis stores only its SHA-256, with an
 * absolute TTL. Revocation is a DEL, effective on the next request. A
 * per-user set allows revoking every session of a user (password change,
 * account disabled).
 */
export class RedisSessionStore {
  constructor(
    private readonly redis: Redis,
    private readonly namespace = RedisNamespace.Session,
  ) {}

  private key(token: string): string {
    return `${this.namespace}:${createHash("sha256").update(token, "utf8").digest("hex")}`;
  }

  private userKey(userId: string): string {
    return `${this.namespace}-user:${userId}`;
  }

  async create(userId: string, ttlSeconds: number): Promise<{ token: string; expiresAt: Date }> {
    const token = `${SESSION_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const now = Date.now();
    const expiresAt = new Date(now + ttlSeconds * MS_PER_SECOND);
    const session: UserSession = { userId, createdAt: new Date(now).toISOString(), expiresAt: expiresAt.toISOString() };

    try {
      await this.redis
        .multi()
        .set(this.key(token), JSON.stringify(session), "EX", ttlSeconds)
        .sadd(this.userKey(userId), this.key(token))
        .expire(this.userKey(userId), ttlSeconds)
        .exec();
    } catch (err) {
      throw new InfrastructureError("Session store unavailable", { cause: (err as Error).message });
    }

    return { token, expiresAt };
  }

  /** Null for an unknown, expired or revoked token. Throws InfrastructureError if Redis is down (fail closed). */
  async get(token: string): Promise<UserSession | null> {
    let raw: string | null;

    try {
      raw = await this.redis.get(this.key(token));
    } catch (err) {
      throw new InfrastructureError("Session store unavailable", { cause: (err as Error).message });
    }

    return raw ? (JSON.parse(raw) as UserSession) : null;
  }

  async revoke(token: string): Promise<void> {
    await this.redis.del(this.key(token)).catch(() => undefined);
  }

  async revokeAllForUser(userId: string): Promise<void> {
    try {
      const keys = await this.redis.smembers(this.userKey(userId));

      if (keys.length > 0) await this.redis.del(...keys);

      await this.redis.del(this.userKey(userId));
    } catch {
      // sessions still expire on their TTL
    }
  }

  static generateToken(bytes = 32): string {
    return randomBytes(bytes).toString("base64url");
  }
}
