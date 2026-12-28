import { createHash, randomBytes } from "node:crypto";
import { InfrastructureError } from "@pulsehook/core";
import type { Redis } from "./redis";
import { RedisNamespace } from "./redis-keys";

export interface OidcStateRecord {
  /** Echoed back inside the ID token; binds the token to this sign-in attempt. */
  nonce: string;
  /** PKCE verifier; only its SHA-256 challenge went to the identity provider. */
  codeVerifier: string;
}

/**
 * Pending single-sign-on attempts (ADR-019). The `state` value handed to the
 * browser is random; Redis keeps only its SHA-256 and the nonce/PKCE verifier
 * behind it, for a few minutes. Taking a state deletes it in the same
 * transaction, so a callback can never be replayed.
 */
export class OidcStateStore {
  constructor(
    private readonly redis: Redis,
    private readonly namespace = RedisNamespace.OidcState,
  ) {}

  private key(state: string): string {
    return `${this.namespace}:${createHash("sha256").update(state, "utf8").digest("hex")}`;
  }

  async create(ttlSeconds: number): Promise<{ state: string; record: OidcStateRecord }> {
    const state = randomBytes(32).toString("base64url");

    const record: OidcStateRecord = {
      nonce: randomBytes(24).toString("base64url"),
      codeVerifier: randomBytes(48).toString("base64url"),
    };

    try {
      await this.redis.set(this.key(state), JSON.stringify(record), "EX", ttlSeconds);
    } catch (err) {
      throw new InfrastructureError("State store unavailable", { cause: (err as Error).message });
    }

    return { state, record };
  }

  /** The record for a state, deleted as it is read; null when unknown, expired or already used. */
  async take(state: string): Promise<OidcStateRecord | null> {
    try {
      const results = await this.redis.multi().get(this.key(state)).del(this.key(state)).exec();
      const raw = results?.[0]?.[1];

      return typeof raw === "string" ? (JSON.parse(raw) as OidcStateRecord) : null;
    } catch (err) {
      throw new InfrastructureError("State store unavailable", { cause: (err as Error).message });
    }
  }
}
