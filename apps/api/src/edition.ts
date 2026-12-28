import type { Provider, Type } from "@nestjs/common";
import type { AppConfig } from "@pulsehook/config";
import type { ControlPlaneRepository, ExtensionPermission, QuotaGate, StorageRepository } from "@pulsehook/core";
import type { Logger, PulseHookMetrics } from "@pulsehook/observability";
import type { Platform } from "@pulsehook/platform";
import type { RealtimeBus, Redis } from "@pulsehook/queue";
import type { EnvelopeEncryptionService } from "@pulsehook/security";

/** The services behind PLATFORM_SERVICES: what every edition has, plus an optional quota gate. */
export type ApiPlatform = Platform & { quota: QuotaGate | null };

export interface PlatformBuildDeps {
  config: AppConfig;
  storage: StorageRepository;
  repo: ControlPlaneRepository;
  redis: Redis;
  encryption: EnvelopeEncryptionService;
  realtime: RealtimeBus;
  logger: Logger;
  metrics: PulseHookMetrics;
}

/** What an edition adds to the API: its own platform services, routes and providers. Passed to createApiApp; the open build passes none. */
export interface Edition {
  /** Called once, after `seed` has completed: what seed opens (an edition's own storage) is ready here. */
  buildPlatform(deps: PlatformBuildDeps): ApiPlatform;
  /** Runs once the database is connected, before `buildPlatform` and before the first request. */
  seed?(repo: ControlPlaneRepository, logger: Logger, config: AppConfig): Promise<void>;
  controllers: Type<unknown>[];
  providers: Provider[];
  /** Permissions the edition's routes check, beyond the gateway's (ADR-027). */
  permissions?: readonly ExtensionPermission[];
  /** Routes (relative to the API prefix) whose bodies must stay raw bytes, with their size cap. */
  rawBodyRoutes?: { path: string; limitBytes: number }[];
}
