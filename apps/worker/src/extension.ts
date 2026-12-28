/**
 * What an edition may use from the worker (ADR-026, ADR-027): the binary's
 * entry point, the runtime and the edition contract. The package exports only
 * this entry (`@pulsehook/worker/extension`); everything else is internal.
 */
export { runWorker } from "./run";

export { WorkerRuntime, type WorkerRuntimeOptions } from "./runtime";

export type { ComposedWorkerPlatform, MaintenanceJob, WorkerEdition, WorkerPlatformDeps } from "./edition";
