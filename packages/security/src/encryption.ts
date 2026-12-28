import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { EncryptionEnvelope } from "@pulsehook/core";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH_BYTES = 12; // 96-bit nonce, the NIST-recommended size for GCM
const AUTH_TAG_LENGTH_BYTES = 16;
const KEY_LENGTH_BYTES = 32; // AES-256

/**
 * Thrown when a ciphertext cannot be authenticated (tampering, corruption, or
 * a wrong/missing key). Deliberately does NOT distinguish "wrong key" from
 * "tampered ciphertext" in its message — GCM's authentication tag check
 * fails identically for both, and leaking the distinction would help an
 * attacker probe for valid key IDs.
 */
export class PayloadDecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadDecryptionError";
  }
}

export class UnknownEncryptionKeyError extends Error {
  constructor(public readonly keyId: string) {
    super(`No encryption key registered for keyId "${keyId}"`);
    this.name = "UnknownEncryptionKeyError";
  }
}

/**
 * Envelope encryption service implementing spec §10: AES-256-GCM with an
 * explicit versioned envelope (never bare ciphertext), keyed by `keyId` so
 * historical records remain decryptable across key rotation (ADR-013).
 *
 * Rotation model:
 * - `encrypt` always uses the currently configured key (`currentKeyId`).
 * - `decrypt` looks the record's own `keyId` up in the full key map, so
 *   records written under a retired key stay readable without a bulk rewrite.
 * - Rotating means: generate a new key, add it as the new "current" while
 *   keeping the old one in the historical map, restart the service. Nothing
 *   forces immediate re-encryption of existing rows.
 */
export class EnvelopeEncryptionService {
  constructor(
    private readonly currentKeyId: string,
    private readonly keys: ReadonlyMap<string, Buffer>,
  ) {
    const currentKey = keys.get(currentKeyId);

    if (!currentKey) {
      throw new UnknownEncryptionKeyError(currentKeyId);
    }

    for (const [keyId, key] of keys) {
      if (key.length !== KEY_LENGTH_BYTES) {
        throw new Error(`Encryption key "${keyId}" must be exactly ${KEY_LENGTH_BYTES} bytes, got ${key.length}`);
      }
    }
  }

  encrypt(plaintext: Buffer): EncryptionEnvelope {
    const key = this.keys.get(this.currentKeyId);

    if (!key) throw new UnknownEncryptionKeyError(this.currentKeyId);

    const iv = randomBytes(IV_LENGTH_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH_BYTES });
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      version: 1,
      algorithm: "AES-256-GCM",
      keyId: this.currentKeyId,
      iv: iv.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      authTag: authTag.toString("base64"),
    };
  }

  decrypt(envelope: EncryptionEnvelope): Buffer {
    if (envelope.version !== 1) {
      throw new PayloadDecryptionError(`Unsupported envelope version: ${envelope.version}`);
    }

    if (envelope.algorithm !== "AES-256-GCM") {
      throw new PayloadDecryptionError(`Unsupported envelope algorithm: ${envelope.algorithm}`);
    }

    const key = this.keys.get(envelope.keyId);

    if (!key) {
      throw new UnknownEncryptionKeyError(envelope.keyId);
    }

    let iv: Buffer, ciphertext: Buffer, authTag: Buffer;

    try {
      iv = Buffer.from(envelope.iv, "base64");
      ciphertext = Buffer.from(envelope.ciphertext, "base64");
      authTag = Buffer.from(envelope.authTag, "base64");
    } catch {
      throw new PayloadDecryptionError("Envelope fields are not valid base64");
    }

    if (iv.length !== IV_LENGTH_BYTES) {
      throw new PayloadDecryptionError(`Invalid IV length: expected ${IV_LENGTH_BYTES} bytes`);
    }

    if (authTag.length !== AUTH_TAG_LENGTH_BYTES) {
      throw new PayloadDecryptionError(`Invalid auth tag length: expected ${AUTH_TAG_LENGTH_BYTES} bytes`);
    }

    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH_BYTES });

    decipher.setAuthTag(authTag);

    try {
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      // GCM final() throws when the auth tag doesn't match — this is the
      // tamper-detection path (spec §10, §25 "encryption tampering" test).
      throw new PayloadDecryptionError("Ciphertext failed authentication (tampered, corrupted, or wrong key)");
    }
  }
}
