import type { AppConfig } from "@pulsehook/config";
import type { ControlPlaneRepository, StorageRepository } from "@pulsehook/core";
import type { Logger, PulseHookMetrics } from "@pulsehook/observability";
import { buildPlatform, platformConfigFrom, type Platform } from "@pulsehook/platform";
import type { RealtimeBus, Redis } from "@pulsehook/queue";
import type { EnvelopeEncryptionService } from "@pulsehook/security";

/** A cluster-wide scheduled job the edition adds to the worker. */
export interface MaintenanceJob {
  name: string;
  everyMs: number;
  run: () => Promise<number>;
}

export interface WorkerPlatformDeps {
  config: AppConfig;
  storage: StorageRepository;
  repo: ControlPlaneRepository;
  redis: Redis;
  encryption: EnvelopeEncryptionService;
  realtime: RealtimeBus;
  logger: Logger;
  metrics: PulseHookMetrics;
}

export interface ComposedWorkerPlatform {
  platform: Platform;
  jobs: MaintenanceJob[];
  /** Opens what the edition needs (its own storage connections); awaited after the database connects, before any work. */
  start?: () => Promise<void>;
  /** Closes what the edition opened; called after the worker's own connections close. */
  close?: () => Promise<void>;
}

export interface WorkerEdition {
  create(deps: WorkerPlatformDeps): ComposedWorkerPlatform;
}

/** The services the worker shares with the API (so both compile and cache policy identically, ADR-018), and the jobs the edition adds. */
export function composeWorkerPlatform(
  deps: WorkerPlatformDeps,
  edition: WorkerEdition | undefined,
): ComposedWorkerPlatform {
  if (edition) return edition.create(deps);

  const { storage, repo, redis, config, logger, metrics } = deps;

  return {
    platform: buildPlatform({ storage, repo, redis, config: platformConfigFrom(config), logger, metrics }),
    jobs: [],
  };
}
