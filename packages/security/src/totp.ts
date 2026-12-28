import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { MS_PER_SECOND } from "@pulsehook/core";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export const TOTP_PERIOD_SECONDS = 30;

export const TOTP_DIGITS = 6;

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;

    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];

  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/=+$/, "").replace(/\s+/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];

  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);

    if (idx < 0) throw new Error("Invalid base32 character");

    value = (value << 5) | idx;
    bits += 5;

    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(out);
}

/** A 160-bit shared secret, base32 encoded (what authenticator apps expect). */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** RFC 4226 HOTP with HMAC-SHA-1 (the algorithm every authenticator app supports). */
function hotp(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);

  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", key).update(msg).digest();
  const offset = (mac[mac.length - 1] as number) & 0x0f;

  const bin =
    (((mac[offset] as number) & 0x7f) << 24) |
    (((mac[offset + 1] as number) & 0xff) << 16) |
    (((mac[offset + 2] as number) & 0xff) << 8) |
    ((mac[offset + 3] as number) & 0xff);

  return (bin % 10 ** TOTP_DIGITS).toString().padStart(TOTP_DIGITS, "0");
}

export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / MS_PER_SECOND / TOTP_PERIOD_SECONDS);
}

export function totpCode(secretBase32: string, nowMs: number): string {
  return hotp(base32Decode(secretBase32), totpStep(nowMs));
}

export interface TotpCheck {
  ok: boolean;
  /** The time step the code matched; callers store it so the same code can never be used twice. */
  step: number | null;
}

/**
 * Accepts the current step and one either side (clock drift), and refuses any
 * step at or before `lastUsedStep`, so a code that was already accepted (or
 * an older one) cannot be replayed. Every candidate is compared in constant time.
 */
export function verifyTotp(secretBase32: string, code: string, nowMs: number, lastUsedStep: number | null): TotpCheck {
  if (!/^\d{6}$/.test(code)) return { ok: false, step: null };

  const key = base32Decode(secretBase32);
  const given = Buffer.from(code);
  const current = totpStep(nowMs);
  let matched: number | null = null;

  for (const step of [current - 1, current, current + 1]) {
    const expected = Buffer.from(hotp(key, step));

    if (timingSafeEqual(given, expected) && (lastUsedStep === null || step > lastUsedStep)) matched = step;
  }

  return matched === null ? { ok: false, step: null } : { ok: true, step: matched };
}

export function otpauthUrl(input: { secret: string; account: string; issuer: string }): string {
  const label = `${encodeURIComponent(input.issuer)}:${encodeURIComponent(input.account)}`;

  const params = new URLSearchParams({
    secret: input.secret,
    issuer: input.issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });

  return `otpauth://totp/${label}?${params.toString()}`;
}

const RECOVERY_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // no 0/O/1/I

/** Ten single-use codes shown once, like `7K4Q9-M2XDA`; only their hashes are stored. */
export function generateRecoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, () => {
    const chars = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join("");

    return `${chars.slice(0, 5)}-${chars.slice(5)}`;
  });
}

export function normalizeRecoveryCode(input: string): string | null {
  const cleaned = input.replace(/[\s-]/g, "").toUpperCase();

  return /^[2-9A-HJ-NP-Z]{10}$/.test(cleaned) ? `${cleaned.slice(0, 5)}-${cleaned.slice(5)}` : null;
}

export function hashRecoveryCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}
