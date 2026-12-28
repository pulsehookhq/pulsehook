import { ConfigValidationError, loadConfig } from "@pulsehook/config";
import type { WorkerEdition } from "./edition";
import { WorkerRuntime } from "./runtime";

async function main(edition: WorkerEdition | undefined): Promise<void> {
  let config;

  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      // Issue descriptions only; never echo values that may be secrets.
      process.stderr.write(`${JSON.stringify({ level: "fatal", msg: "invalid configuration", issues: err.issues })}\n`);
      process.exit(78);
    }

    throw err;
  }

  const runtime = new WorkerRuntime(config, { edition });
  let stopping = false;

  const shutdown = (signal: string) => {
    if (stopping) return;

    stopping = true;
    runtime.logger.info({ signal }, "shutdown signal received");

    runtime
      .stop()
      .then(() => process.exit(0))
      .catch((err: Error) => {
        runtime.logger.error({ err: { message: err.message } }, "error during shutdown");
        process.exit(1);
      });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await runtime.start();
}

/** Starts the worker process: configuration, the runtime, graceful shutdown. */
export function runWorker(edition?: WorkerEdition): void {
  main(edition).catch((err: Error) => {
    process.stderr.write(
      `${JSON.stringify({ level: "fatal", msg: "worker failed to start", err: { name: err.name, message: err.message } })}\n`,
    );

    process.exit(1);
  });
}
