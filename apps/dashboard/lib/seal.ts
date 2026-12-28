import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Seals a value into an opaque, authenticated token (AES-256-GCM,
 * version-prefixed) so the dashboard session cookie carries the operator's
 * API key without it ever being readable or forgeable by the browser.
 * Format: v1.<iv>.<ciphertext>.<tag> (base64url). Any tampering fails the
 * GCM tag check and the session is treated as absent.
 */
export function seal(plaintext: string, key: Buffer, expiresAtMs: number): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = JSON.stringify({ v: plaintext, exp: expiresAtMs });
  const ct = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), ct.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(
    ".",
  );
}

export function unseal(token: string, key: Buffer, nowMs: number = Date.now()): string | null {
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parts[1]!, "base64url"));
    decipher.setAuthTag(Buffer.from(parts[3]!, "base64url"));
    const body = Buffer.concat([decipher.update(Buffer.from(parts[2]!, "base64url")), decipher.final()]).toString(
      "utf8",
    );
    const parsed = JSON.parse(body) as { v: unknown; exp: unknown };
    if (typeof parsed.v !== "string" || typeof parsed.exp !== "number" || parsed.exp < nowMs) return null;
    return parsed.v;
  } catch {
    return null;
  }
}
