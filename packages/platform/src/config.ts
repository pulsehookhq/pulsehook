import type { AppConfig } from "@pulsehook/config";
import type { PlatformConfig } from "./composition";

/** The platform's view of the process configuration. */
export function platformConfigFrom(config: AppConfig): PlatformConfig {
  return {
    // The configured limits; they apply to every organization unless a limits provider decides otherwise (ADR-027).
    baseline: {
      payloadMaxBytes: config.http.maxPayloadBytes,
      ingestRate: { perSec: config.rateLimit.ingest.refillPerSec, burst: config.rateLimit.ingest.capacity },
      deliveryRate: null,
    },
    policy: config.controlPlane.policy,
  };
}
