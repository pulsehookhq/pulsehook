import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EnvelopeEncryptionService } from "@pulsehook/security";
import { checkEnvelopes, formatReport } from "./envelope-check";

const oldKey = randomBytes(32);
const newKey = randomBytes(32);
const writerBeforeRotation = new EnvelopeEncryptionService("k-old", new Map([["k-old", oldKey]]));

const writerAfterRotation = new EnvelopeEncryptionService(
  "k-new",
  new Map([
    ["k-old", oldKey],
    ["k-new", newKey],
  ]),
);

const rows = (table: string, column: string, keyId: string | null, count: number) =>
  JSON.stringify({ kind: "rows", table, column, keyId, rows: count });

const sample = (table: string, column: string, envelope: unknown) =>
  JSON.stringify({ kind: "sample", table, column, envelope });

const restored = [
  rows("events", "payload_ciphertext", "k-old", 40),
  rows("events", "payload_ciphertext", "k-new", 2),
  sample("events", "payload_ciphertext", writerBeforeRotation.encrypt(Buffer.from('{"order":1}'))),
  sample("events", "payload_ciphertext", writerAfterRotation.encrypt(Buffer.from('{"order":2}'))),
  rows("webhook_sources", "secret_ciphertext", "k-new", 1),
  sample("webhook_sources", "secret_ciphertext", writerAfterRotation.encrypt(Buffer.from("whsec_secret"))),
];

describe("checkEnvelopes", () => {
  it("passes when every key the rows use is configured and decrypts them", () => {
    const report = checkEnvelopes(restored, writerAfterRotation);

    expect(report.failures).toEqual([]);
    expect(report.usages).toHaveLength(3);
    expect(report.usages.find((u) => u.keyId === "k-old")).toMatchObject({ rows: 40, sampled: 1, decrypted: 1 });
    expect(formatReport(report)).toMatch(/^OK: /m);
  });

  it("names a key the rows use that is not configured", () => {
    const withoutOldKey = new EnvelopeEncryptionService("k-new", new Map([["k-new", newKey]]));
    const report = checkEnvelopes(restored, withoutOldKey);

    expect(report.failures).toEqual(['events.payload_ciphertext: key "k-old" is not configured; rows using it: 40']);
  });

  it("fails when a configured key does not decrypt the rows, and never prints what it decrypts", () => {
    const wrongKey = new EnvelopeEncryptionService(
      "k-new",
      new Map([
        ["k-old", oldKey],
        ["k-new", randomBytes(32)],
      ]),
    );

    const report = checkEnvelopes(restored, wrongKey);
    const text = formatReport(report);

    expect(report.failures).toEqual([
      'events.payload_ciphertext: key "k-new" does not decrypt 1 of 1 sampled rows',
      'webhook_sources.secret_ciphertext: key "k-new" does not decrypt 1 of 1 sampled rows',
    ]);

    expect(text).toMatch(/^FAILED:/m);
    expect(text).not.toMatch(/order|whsec_secret/);
    expect(formatReport(checkEnvelopes(restored, writerAfterRotation))).not.toMatch(/order|whsec_secret/);
  });

  it("fails on rows without a key id, keys with no sampled row, and unreadable input", () => {
    const report = checkEnvelopes(
      [
        rows("delivery_targets", "headers_ciphertext", null, 3),
        rows("events", "payload_ciphertext", "k-new", 5),
        "not json",
      ],
      writerAfterRotation,
    );

    expect(report.failures).toEqual([
      "input line 3 is not readable",
      "delivery_targets.headers_ciphertext: rows without a key id: 3",
      'events.payload_ciphertext: no row under key "k-new" was sampled',
    ]);
  });

  it("reports an empty database as nothing to decrypt", () => {
    const report = checkEnvelopes([], writerAfterRotation);

    expect(report.failures).toEqual([]);
    expect(formatReport(report)).toBe("No encrypted rows: nothing to decrypt.\n");
  });
});
