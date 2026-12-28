import type { EncryptionEnvelope } from "@pulsehook/core";
import { UnknownEncryptionKeyError } from "@pulsehook/security";

export interface EnvelopeDecryptor {
  decrypt(envelope: EncryptionEnvelope): Buffer;
}

export interface KeyUsage {
  table: string;
  column: string;
  keyId: string | null;
  rows: number;
  sampled: number;
  decrypted: number;
  unknownKey: boolean;
}

export interface EnvelopeCheckReport {
  usages: KeyUsage[];
  failures: string[];
}

type InputLine =
  | { kind: "rows"; table: string; column: string; keyId: string | null; rows: number }
  | { kind: "sample"; table: string; column: string; envelope: EncryptionEnvelope };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLine(raw: string): InputLine | null {
  let value: unknown;

  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(value) || typeof value.table !== "string" || typeof value.column !== "string") return null;

  const { table, column } = value;

  if (
    value.kind === "rows" &&
    typeof value.rows === "number" &&
    (typeof value.keyId === "string" || value.keyId === null)
  ) {
    return { kind: "rows", table, column, keyId: value.keyId, rows: value.rows };
  }

  if (value.kind === "sample" && isRecord(value.envelope)) {
    return { kind: "sample", table, column, envelope: value.envelope as unknown as EncryptionEnvelope };
  }

  return null;
}

/**
 * Checks the envelopes of a restored database against the configured keys: every key id the rows
 * reference must be configured, and every sampled row must decrypt. The input is one JSON object
 * per line, as scripts/restore-check.sh writes them. Decrypted bytes are discarded.
 */
export function checkEnvelopes(lines: Iterable<string>, decryptor: EnvelopeDecryptor): EnvelopeCheckReport {
  const usages = new Map<string, KeyUsage>();
  const failures: string[] = [];

  const usageOf = (table: string, column: string, keyId: string | null): KeyUsage => {
    const id = JSON.stringify([table, column, keyId]);
    let usage = usages.get(id);

    if (!usage) {
      usage = { table, column, keyId, rows: 0, sampled: 0, decrypted: 0, unknownKey: false };
      usages.set(id, usage);
    }

    return usage;
  };

  let lineNumber = 0;

  for (const raw of lines) {
    lineNumber += 1;

    const line = parseLine(raw);

    if (!line) {
      failures.push(`input line ${lineNumber} is not readable`);
      continue;
    }

    if (line.kind === "rows") {
      usageOf(line.table, line.column, line.keyId).rows += line.rows;
      continue;
    }

    const keyId = typeof line.envelope.keyId === "string" ? line.envelope.keyId : null;
    const usage = usageOf(line.table, line.column, keyId);

    usage.sampled += 1;

    try {
      decryptor.decrypt(line.envelope);
      usage.decrypted += 1;
    } catch (err) {
      if (err instanceof UnknownEncryptionKeyError) usage.unknownKey = true;
    }
  }

  for (const usage of usages.values()) {
    const where = `${usage.table}.${usage.column}`;

    if (usage.keyId === null) {
      failures.push(`${where}: rows without a key id: ${usage.rows}`);
    } else if (usage.unknownKey) {
      failures.push(`${where}: key "${usage.keyId}" is not configured; rows using it: ${usage.rows}`);
    } else if (usage.sampled === 0) {
      failures.push(`${where}: no row under key "${usage.keyId}" was sampled`);
    } else if (usage.decrypted < usage.sampled) {
      failures.push(
        `${where}: key "${usage.keyId}" does not decrypt ${usage.sampled - usage.decrypted} of ${usage.sampled} sampled rows`,
      );
    }
  }

  return { usages: [...usages.values()], failures };
}

export function formatReport(report: EnvelopeCheckReport): string {
  const usages = [...report.usages].sort(
    (a, b) =>
      a.table.localeCompare(b.table) ||
      a.column.localeCompare(b.column) ||
      (a.keyId ?? "").localeCompare(b.keyId ?? ""),
  );

  const out = usages.map(
    (u) =>
      `${`${u.table}.${u.column}`.padEnd(40)} key ${(u.keyId ?? "(none)").padEnd(20)} ${String(u.rows).padStart(10)} rows   ${u.decrypted}/${u.sampled} sampled decrypt`,
  );

  if (report.failures.length > 0) {
    out.push("FAILED:", ...report.failures.map((failure) => `  - ${failure}`));
  } else if (usages.length === 0) {
    out.push("No encrypted rows: nothing to decrypt.");
  } else {
    out.push("OK: every key these rows use is configured and decrypts them.");
  }

  return `${out.join("\n")}\n`;
}
