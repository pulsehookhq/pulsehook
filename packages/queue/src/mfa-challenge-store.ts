import { createHash, randomBytes } from "node:crypto";
import { InfrastructureError, MS_PER_SECOND } from "@pulsehook/core";
import type { Redis } from "./redis";
import { RedisNamespace } from "./redis-keys";

/** Prefix of the short-lived token handed out between the password step and the second factor. */
export const MFA_CHALLENGE_PREFIX = "phm_";

/**
 * Counts an attempt and returns the user, or false once the budget is spent
 * (the challenge is then burned). One script, so parallel guesses cannot
 * exceed the budget.
 */
const ATTEMPT_LUA = `
local userId = redis.call('GET', KEYS[1])
if not userId then return false end
local n = redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[2]))
if n > tonumber(ARGV[1]) then
  redis.call('DEL', KEYS[1], KEYS[2])
  return false
end
return userId
`;

/**
 * Second-factor challenges (ADR-019). After the right password for an account with MFA, login returns one of
 * these instead of a session. Redis stores only the token's SHA-256, for a few minutes, with a small attempt
 * budget; a successful second factor consumes it.
 */
export class MfaChallengeStore {
  constructor(
    private readonly redis: Redis,
    private readonly namespace = RedisNamespace.MfaChallenge,
  ) {}

  private hash(token: string): string {
    return createHash("sha256").update(token, "utf8").digest("hex");
  }

  private key(token: string): string {
    return `${this.namespace}:${this.hash(token)}`;
  }

  private attemptsKey(token: string): string {
    return `${this.namespace}-attempts:${this.hash(token)}`;
  }

  async create(userId: string, ttlSeconds: number): Promise<{ token: string; expiresAt: Date }> {
    const token = `${MFA_CHALLENGE_PREFIX}${randomBytes(32).toString("base64url")}`;

    try {
      await this.redis.set(this.key(token), userId, "EX", ttlSeconds);
    } catch (err) {
      throw new InfrastructureError("Challenge store unavailable", { cause: (err as Error).message });
    }

    return { token, expiresAt: new Date(Date.now() + ttlSeconds * MS_PER_SECOND) };
  }

  /** The user the challenge belongs to, or null when it is unknown, expired, consumed or out of attempts. Fails closed. */
  async attempt(token: string, maxAttempts: number, ttlSeconds: number): Promise<string | null> {
    try {
      const result = await this.redis.eval(
        ATTEMPT_LUA,
        2,
        this.key(token),
        this.attemptsKey(token),
        maxAttempts,
        ttlSeconds,
      );

      return typeof result === "string" ? result : null;
    } catch (err) {
      throw new InfrastructureError("Challenge store unavailable", { cause: (err as Error).message });
    }
  }

  async consume(token: string): Promise<void> {
    await this.redis.del(this.key(token), this.attemptsKey(token)).catch(() => undefined);
  }
}
