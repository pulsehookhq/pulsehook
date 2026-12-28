import type { ControlEventType } from "@pulsehook/core";
import type { Redis } from "./redis";
import { RedisChannel } from "./redis-keys";

export const CONTROL_CHANNEL = RedisChannel.Control;

/** The `organizationId` of an event that concerns every organization. */
export const ALL_ORGANIZATIONS = "*";

export type { ControlEventType };

export interface ControlEvent {
  type: ControlEventType;
  organizationId: string;
  resourceId?: string;
  at: string;
}

/**
 * Pub/sub is fire-and-forget: a process that misses a message keeps its
 * in-process policy until the local TTL expires (POLICY_CACHE_TTL_SECONDS),
 * which bounds staleness. The shared Redis copy is deleted synchronously by
 * the publisher, so it is never stale.
 */
export class ControlBus {
  constructor(private readonly publisher: Redis) {}

  async publish(event: Omit<ControlEvent, "at">): Promise<void> {
    try {
      await this.publisher.publish(CONTROL_CHANNEL, JSON.stringify({ ...event, at: new Date().toISOString() }));
    } catch {
      // best-effort; the local TTL bounds staleness (see class comment)
    }
  }

  /** `subscriber` must be a dedicated connection (subscriber mode). */
  static async subscribe(subscriber: Redis, handler: (event: ControlEvent) => void): Promise<() => Promise<void>> {
    await subscriber.subscribe(CONTROL_CHANNEL);

    const listener = (channel: string, message: string) => {
      if (channel !== CONTROL_CHANNEL) return;

      try {
        const event = JSON.parse(message) as ControlEvent;

        if (typeof event.organizationId === "string") handler(event);
      } catch {
        // malformed message: ignore
      }
    };

    subscriber.on("message", listener);

    return async () => {
      subscriber.off("message", listener);
      await subscriber.unsubscribe(CONTROL_CHANNEL);
    };
  }
}
