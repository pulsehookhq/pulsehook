import "reflect-metadata";
import { ConfigValidationError, loadConfig } from "@pulsehook/config";
import type { Logger } from "@pulsehook/observability";
import { createApiApp } from "./bootstrap";
import type { Edition } from "./edition";
import { LOGGER } from "./tokens";

async function main(edition: Edition | undefined): Promise<void> {
  let config;

  try {
    config = loadConfig();
  } catch (err) {
    // Fail fast on invalid configuration (spec §27). Only issue descriptions
    // are printed — never the offending values, which may be secrets.
    if (err instanceof ConfigValidationError) {
      process.stderr.write(`${JSON.stringify({ level: "fatal", msg: "invalid configuration", issues: err.issues })}\n`);
      process.exit(78);
    }

    throw err;
  }

  const app = await createApiApp(config, { edition });
  const logger = app.get<Logger>(LOGGER);

  // Graceful shutdown: stop accepting connections, run module shutdown hooks
  // (queue producer, database, Redis), then exit 0.
  let stopping = false;

  const shutdown = (signal: NodeJS.Signals) => {
    if (stopping) return;

    stopping = true;
    logger.info({ signal }, "shutdown signal received");

    app
      .close()
      .then(() => process.exit(0))
      .catch((err: Error) => {
        logger.error({ err: { message: err.message } }, "error during shutdown");
        process.exit(1);
      });
  };

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  // Last-resort safety net: an exception or rejection that escapes every
  // local handler (e.g. an unlistened stream 'error' event) would otherwise
  // crash the process with no log line. Log it, then exit non-zero so the
  // orchestrator restarts the process instead of it silently vanishing.
  process.on("uncaughtException", (err: Error) => {
    logger.error({ err: { name: err.name, message: err.message } }, "uncaught exception");

    if (stopping) return;

    stopping = true;

    app
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(1));
  });

  process.on("unhandledRejection", (reason: unknown) => {
    const err = reason instanceof Error ? { name: reason.name, message: reason.message } : { message: String(reason) };

    logger.error({ err }, "unhandled rejection");
  });

  await app.listen(config.http.port, "0.0.0.0");
  logger.info({ port: config.http.port, databaseDriver: config.database.driver }, "pulsehook api listening");
}

/** Starts the API process: configuration, the app, graceful shutdown, then listening. */
export function runApi(edition?: Edition): void {
  main(edition).catch((err: Error) => {
    process.stderr.write(
      `${JSON.stringify({ level: "fatal", msg: "api failed to start", err: { name: err.name, message: err.message } })}\n`,
    );

    process.exit(1);
  });
}
