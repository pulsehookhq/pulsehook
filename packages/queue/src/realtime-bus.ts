import type { Redis } from "./redis";
import { RedisChannel } from "./redis-keys";

export const REALTIME_CHANNEL = RedisChannel.Realtime;

/**
 * Dashboard update notifications (spec §20). Carries identifiers and
 * outcomes only — never payloads, headers, or secrets — because every API
 * instance fans these out to SSE subscribers.
 */
export type RealtimeEvent =
  | { type: "event.received"; tenantId: string; eventId: string; provider: string; eventType: string; at: string }
  | { type: "event.duplicate"; tenantId: string; eventId: string | null; provider: string; at: string }
  | {
      type: "delivery.attempted";
      tenantId: string;
      eventId: string;
      targetId: string;
      attemptNumber: number;
      outcome: string;
      httpStatus: number | null;
      latencyMs: number;
      at: string;
    }
  | { type: "event.delivered"; tenantId: string; eventId: string; targetId: string; at: string }
  | { type: "event.dead_lettered"; tenantId: string; eventId: string; targetId: string; reason: string; at: string }
  | { type: "event.replayed"; tenantId: string; eventId: string; targetId: string; initiatedBy: string; at: string }
  | { type: "circuit.opened"; tenantId: string; targetId: string; at: string }
  | { type: "quota.threshold"; tenantId: string; meter: string; percent: number; limit: number; at: string };

/**
 * Redis pub/sub fan-out so every API replica sees events produced by any
 * worker or API replica. Publishing is best-effort: a dropped realtime
 * notification degrades the dashboard's liveness, never delivery itself.
 */
export class RealtimeBus {
  constructor(private readonly publisher: Redis) {}

  async publish(event: RealtimeEvent): Promise<void> {
    try {
      await this.publisher.publish(REALTIME_CHANNEL, JSON.stringify(event));
    } catch {
      // intentionally best-effort; see class comment
    }
  }

  /**
   * `subscriber` must be a dedicated connection: a Redis connection in
   * subscriber mode cannot issue regular commands.
   */
  static async subscribe(subscriber: Redis, handler: (event: RealtimeEvent) => void): Promise<() => Promise<void>> {
    await subscriber.subscribe(REALTIME_CHANNEL);

    const listener = (channel: string, message: string) => {
      if (channel !== REALTIME_CHANNEL) return;

      try {
        handler(JSON.parse(message) as RealtimeEvent);
      } catch {
        // malformed message: ignore rather than crash the subscriber
      }
    };

    subscriber.on("message", listener);

    return async () => {
      subscriber.off("message", listener);
      await subscriber.unsubscribe(REALTIME_CHANNEL);
    };
  }
}
