import { Inject, Injectable, Optional } from "@nestjs/common";
import type { AppConfig } from "@pulsehook/config";
import {
  AuthenticationError,
  ControlPlaneRepository,
  StorageRepository,
  TenantStatus,
  MS_PER_MINUTE,
  PrincipalKind,
} from "@pulsehook/core";
import { SESSION_TOKEN_PREFIX } from "@pulsehook/queue";
import { API_KEY_PREFIX, apiKeyMatches, parseApiKeyPrefix } from "@pulsehook/security";
import { APP_CONFIG, SESSION_AUTHENTICATOR } from "../../tokens";
import { ApiKeyResolver, type Principal } from "./principal";

/** Turns a `phs_` session token into a principal; implemented by the cloud edition. */
export interface SessionAuthenticatorPort {
  authenticate(token: string): Promise<Principal>;
}

/** A customer key's lastUsedAt is written at most this often, so hot keys don't cause a write per request. */
const TOUCH_INTERVAL_MS = MS_PER_MINUTE;
/** lastTouch is swept at this cadence so a long-lived process doesn't accumulate one entry per distinct key seen. */
const SWEEP_INTERVAL_MS = 10 * TOUCH_INTERVAL_MS;

/**
 * Turns a bearer token into a principal (ADR-019). The token's prefix says
 * what it is: `phk_` customer API key, `phs_` user session (only when the
 * edition provides sessions), anything else is checked against the operator
 * keys from the environment. Revoked or expired keys, expired sessions,
 * disabled users and deleted organizations are refused here, on every
 * request, so revocation is immediate.
 */
@Injectable()
export class IdentityService {
  private readonly operators: ApiKeyResolver;
  private readonly lastTouch = new Map<string, number>();

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(ControlPlaneRepository) private readonly repo: ControlPlaneRepository,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Optional() @Inject(SESSION_AUTHENTICATOR) private readonly sessions: SessionAuthenticatorPort | null = null,
  ) {
    this.operators = new ApiKeyResolver(config.auth);
    setInterval(() => this.sweepLastTouch(), SWEEP_INTERVAL_MS).unref();
  }

  /** Evicts entries whose touch window has already elapsed, so the map tracks recently-seen keys only, not every key ever seen. */
  private sweepLastTouch(): void {
    const cutoff = Date.now() - TOUCH_INTERVAL_MS;

    for (const [keyId, touchedAt] of this.lastTouch) {
      if (touchedAt < cutoff) this.lastTouch.delete(keyId);
    }
  }

  async authenticate(token: string): Promise<Principal> {
    if (token.startsWith(API_KEY_PREFIX)) return this.apiKey(token);

    if (token.startsWith(SESSION_TOKEN_PREFIX)) {
      if (!this.sessions) throw new AuthenticationError("Invalid API key");

      return this.sessions.authenticate(token);
    }

    const operator = this.operators.resolve(token);

    if (!operator) throw new AuthenticationError("Invalid API key");

    return operator;
  }

  private async apiKey(token: string): Promise<Principal> {
    const prefix = parseApiKeyPrefix(token);
    const key = prefix ? await this.repo.getApiKeyByPrefix(prefix) : null;

    if (!key || !apiKeyMatches(token, key.keyHash)) throw new AuthenticationError("Invalid API key");

    if (key.revokedAt) throw new AuthenticationError("API key has been revoked");

    const now = Date.now();

    if (key.expiresAt && key.expiresAt.getTime() <= now) throw new AuthenticationError("API key has expired");

    const org = await this.storage.getTenant(key.organizationId);

    if (!org || org.status === TenantStatus.Deleted) throw new AuthenticationError("Invalid API key");

    if ((this.lastTouch.get(key.id) ?? 0) < now - TOUCH_INTERVAL_MS) {
      this.lastTouch.set(key.id, now);
      void this.repo.touchApiKey(key.id, new Date(now)).catch(() => undefined);
    }

    return {
      kind: PrincipalKind.ApiKey,
      name: `key:${key.keyPrefix}`,
      keyId: key.id,
      organizationId: key.organizationId,
      projectId: key.projectId,
      scopes: key.scopes,
    };
  }
}
