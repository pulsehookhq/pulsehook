import { createInterface } from "node:readline";
import { ConfigValidationError, loadConfig, type AppConfig } from "@pulsehook/config";
import { EnvelopeEncryptionService } from "@pulsehook/security";
import { checkEnvelopes, formatReport } from "./backup/envelope-check";

/** Reads the envelope lines scripts/restore-check.sh writes on stdin and checks them against the configured keys. */
async function main(): Promise<void> {
  let config: AppConfig;

  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      process.stderr.write(`${JSON.stringify({ level: "fatal", msg: "invalid configuration", issues: err.issues })}\n`);
      process.exit(78);
    }

    throw err;
  }

  const lines: string[] = [];

  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (line.trim() !== "") lines.push(line);
  }

  const encryption = new EnvelopeEncryptionService(config.encryption.currentKeyId, config.encryption.historicalKeys);
  const report = checkEnvelopes(lines, encryption);

  process.stdout.write(formatReport(report));
  process.exitCode = report.failures.length === 0 ? 0 : 1;
}

main().catch((err: Error) => {
  process.stderr.write(
    `${JSON.stringify({ level: "fatal", msg: "envelope check failed", err: { name: err.name, message: err.message } })}\n`,
  );

  process.exit(1);
});
