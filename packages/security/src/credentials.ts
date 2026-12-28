import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

/**
 * Credential primitives for the control plane (ADR-019): user passwords and
 * customer API keys. Nothing here logs, and every comparison is constant
 * time over fixed-length digests.
 */

const SCRYPT = { N: 16_384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 } as const;

function scryptAsync(password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** `scrypt$N$r$p$<salt b64>$<hash b64>`: parameters travel with the hash, so they can be raised later. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);

  const key = await scryptAsync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });

  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")].join("$");
}

/** Never throws for a malformed stored hash; returns false. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");

  if (parts.length !== 6 || parts[0] !== "scrypt") return false;

  const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];

  if (![N, r, p].every((n) => Number.isInteger(n) && n > 0) || N > 1 << 20) return false;

  const salt = Buffer.from(parts[4]!, "base64");
  const expected = Buffer.from(parts[5]!, "base64");

  if (salt.length < 8 || expected.length < 32) return false;

  try {
    const actual = await scryptAsync(password, salt, expected.length, { N, r, p, maxmem: SCRYPT.maxmem * 2 });

    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * A precomputed hash to verify against when the email is unknown, so a
 * login for a missing account costs the same scrypt work as a real one and
 * account existence doesn't leak through timing.
 */
let dummyHash: Promise<string> | null = null;

export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(16).toString("hex"));

  return dummyHash;
}

export const API_KEY_PREFIX = "phk_";
const API_KEY_PATTERN = /^phk_([A-Za-z0-9]{12})_([A-Za-z0-9_-]{43})$/;

export interface GeneratedApiKey {
  /** Shown to the customer exactly once. */
  key: string;
  /** Public lookup handle (not secret). */
  prefix: string;
  /** SHA-256 hex of the whole key; the only form that is stored. */
  hash: string;
}

/** `phk_<12-char prefix>_<256-bit secret, base64url>`. Keys are random, so SHA-256 is an appropriate (fast) storage hash. */
export function generateApiKey(): GeneratedApiKey {
  const prefix = randomBytes(9).toString("base64url").replace(/[-_]/g, "0").slice(0, 12);
  const secret = randomBytes(32).toString("base64url");
  const key = `${API_KEY_PREFIX}${prefix}_${secret}`;

  return { key, prefix, hash: hashApiKey(key) };
}

export function parseApiKeyPrefix(key: string): string | null {
  return API_KEY_PATTERN.exec(key)?.[1] ?? null;
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function apiKeyMatches(presented: string, storedHashHex: string): boolean {
  const a = createHash("sha256").update(presented, "utf8").digest();
  const b = Buffer.from(storedHashHex, "hex");

  return b.length === a.length && timingSafeEqual(a, b);
}

/** One-time tokens (invitations): 256 random bits, stored as SHA-256. */
export function generateOneTimeToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");

  return { token, hash: createHash("sha256").update(token, "utf8").digest("hex") };
}

export function hashOneTimeToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
