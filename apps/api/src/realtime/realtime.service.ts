import { createHash, randomBytes } from "node:crypto";
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import type { AppConfig } from "@pulsehook/config";
import { AuthenticationError } from "@pulsehook/core";
import type { Logger } from "@pulsehook/observability";
import { RealtimeBus, type RealtimeEvent, type Redis, RedisNamespace } from "@pulsehook/queue";
import { AuthorizationService } from "../common/auth/authorization.service";
import type { Principal } from "../common/auth/principal";
import { APP_CONFIG, LOGGER, REDIS, REDIS_SUBSCRIBER } from "../tokens";

type Listener = (event: RealtimeEvent) => void;

/** What a redeemed ticket grants: a log-safe name and the organizations whose events it may receive. */
export interface StreamGrant {
  name: string;
  organizations: "*" | string[];
}

/**
 * One Redis subscriber per API process, fanned out in memory to that
 * process's SSE clients; each client only receives events for organizations
 * its principal may see (fixed when the ticket is issued).
 *
 * SSE auth: browsers' EventSource cannot send an Authorization header, and
 * putting a long-lived API key in a URL would leak it into proxy/access
 * logs. So a caller authenticated by bearer token first exchanges it for a
 * random, single-use ticket (stored hashed in Redis, TTL ≤ 5 min, consumed
 * atomically with GETDEL), and opens the stream with that ticket.
 */
@Injectable()
export class RealtimeService implements OnModuleInit, OnModuleDestroy {
  private readonly listeners = new Set<Listener>();
  private unsubscribe: (() => Promise<void>) | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(REDIS_SUBSCRIBER) private readonly subscriber: Redis,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly authz: AuthorizationService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.unsubscribe = await RealtimeBus.subscribe(this.subscriber, (event) => {
      // One listener throwing must not starve the listeners registered after
      // it (other tenants' SSE connections share this fan-out loop).
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (err) {
          this.logger.error(
            { err: err instanceof Error ? { message: err.message } : { message: String(err) } },
            "sse listener failed",
          );
        }
      }
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.unsubscribe?.().catch(() => undefined);
    this.listeners.clear();
  }

  async issueTicket(principal: Principal): Promise<{ ticket: string; expiresInSeconds: number }> {
    const grant: StreamGrant = {
      name: principal.name,
      organizations: await this.authz.visibleOrganizationIds(principal),
    };

    const ticket = randomBytes(32).toString("base64url");
    const ttl = this.config.auth.sseTicketTtlSeconds;

    await this.redis.set(this.ticketKey(ticket), JSON.stringify(grant), "EX", ttl);

    return { ticket, expiresInSeconds: ttl };
  }

  async redeemTicket(ticket: string | undefined): Promise<StreamGrant> {
    if (!ticket || ticket.length > 128) throw new AuthenticationError("Missing or invalid stream ticket");

    const raw = (await this.redis.getdel(this.ticketKey(ticket))) as string | null;

    if (!raw) throw new AuthenticationError("Missing or invalid stream ticket");

    return JSON.parse(raw) as StreamGrant;
  }

  subscribe(grant: StreamGrant, send: (event: RealtimeEvent) => void): () => void {
    const listener: Listener = (event) => {
      if (grant.organizations === "*" || grant.organizations.includes(event.tenantId)) send(event);
    };

    this.listeners.add(listener);
    this.logger.debug({ principal: grant.name, subscribers: this.listeners.size }, "sse subscriber added");

    return () => this.listeners.delete(listener);
  }

  private ticketKey(ticket: string): string {
    return `${RedisNamespace.SseTicket}:${createHash("sha256").update(ticket).digest("hex")}`;
  }
}
