import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EnvelopeEncryptionService, PayloadDecryptionError, UnknownEncryptionKeyError } from "./encryption";

function makeKeys(...ids: string[]): Map<string, Buffer> {
  const map = new Map<string, Buffer>();

  for (const id of ids) map.set(id, randomBytes(32));

  return map;
}

describe("EnvelopeEncryptionService", () => {
  it("round-trips plaintext through encrypt/decrypt", () => {
    const svc = new EnvelopeEncryptionService("k1", makeKeys("k1"));
    const plaintext = Buffer.from('{"hello":"world"}', "utf8");
    const envelope = svc.encrypt(plaintext);

    expect(envelope.version).toBe(1);
    expect(envelope.algorithm).toBe("AES-256-GCM");
    expect(envelope.keyId).toBe("k1");
    expect(svc.decrypt(envelope).toString("utf8")).toBe(plaintext.toString("utf8"));
  });

  it("produces a distinct IV per encryption call", () => {
    const svc = new EnvelopeEncryptionService("k1", makeKeys("k1"));
    const a = svc.encrypt(Buffer.from("same plaintext"));
    const b = svc.encrypt(Buffer.from("same plaintext"));

    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it("detects ciphertext tampering", () => {
    const svc = new EnvelopeEncryptionService("k1", makeKeys("k1"));
    const envelope = svc.encrypt(Buffer.from("sensitive payload"));
    const tampered = { ...envelope, ciphertext: Buffer.from("tampered!!!!").toString("base64") };

    expect(() => svc.decrypt(tampered)).toThrow(PayloadDecryptionError);
  });

  it("detects auth tag tampering", () => {
    const svc = new EnvelopeEncryptionService("k1", makeKeys("k1"));
    const envelope = svc.encrypt(Buffer.from("sensitive payload"));
    const flippedTag = Buffer.from(envelope.authTag, "base64");

    flippedTag[0] = flippedTag[0]! ^ 0xff;
    const tampered = { ...envelope, authTag: flippedTag.toString("base64") };

    expect(() => svc.decrypt(tampered)).toThrow(PayloadDecryptionError);
  });

  it("decrypts records under a historical (non-current) key after rotation", () => {
    const keys = makeKeys("k1");
    const svcOld = new EnvelopeEncryptionService("k1", keys);
    const envelope = svcOld.encrypt(Buffer.from("written before rotation"));

    const rotatedKeys = new Map(keys);

    rotatedKeys.set("k2", randomBytes(32));
    const svcNew = new EnvelopeEncryptionService("k2", rotatedKeys);

    // new writes use the new key...
    const newEnvelope = svcNew.encrypt(Buffer.from("written after rotation"));

    expect(newEnvelope.keyId).toBe("k2");
    // ...but old records remain decryptable via their own keyId.
    expect(svcNew.decrypt(envelope).toString("utf8")).toBe("written before rotation");
  });

  it("throws UnknownEncryptionKeyError when decrypting with an unrecognized keyId", () => {
    const svc = new EnvelopeEncryptionService("k1", makeKeys("k1"));
    const envelope = svc.encrypt(Buffer.from("x"));
    const svcWithoutKey = new EnvelopeEncryptionService("k2", makeKeys("k2"));

    expect(() => svcWithoutKey.decrypt(envelope)).toThrow(UnknownEncryptionKeyError);
  });

  it("rejects a current key that is not registered in the key map", () => {
    expect(() => new EnvelopeEncryptionService("missing", makeKeys("k1"))).toThrow(UnknownEncryptionKeyError);
  });

  it("rejects an unsupported envelope version", () => {
    const svc = new EnvelopeEncryptionService("k1", makeKeys("k1"));
    const envelope = svc.encrypt(Buffer.from("x"));

    expect(() => svc.decrypt({ ...envelope, version: 2 as 1 })).toThrow(PayloadDecryptionError);
  });
});
