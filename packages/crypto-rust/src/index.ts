import { native } from "./native";

/**
 * Rust crypto for PulseHook (ADR-006). All functions are async: the work
 * runs on napi-rs's Tokio pool, not the JS thread. Inputs are borrowed, not
 * copied — do not mutate a Buffer while a call is pending.
 */

const SIGNATURE_BYTES = 32;
const HEX_SIGNATURE = /^[0-9a-fA-F]{64}$/;
const BASE64_SIGNATURE = /^[A-Za-z0-9+/]{43}=$/;

/** Constant-time HMAC-SHA256 verification. Never throws; malformed signatures return false. */
export async function verifyHmacSha256(secret: Buffer, payload: Buffer, signature: Buffer): Promise<boolean> {
  return native.verifyHmacSha256(secret, payload, signature);
}

/** Verifies a hex-encoded signature (GitHub, Stripe, generic). Anything that is not exactly 64 hex chars is rejected without calling the verifier. */
export async function verifyHmacSha256Hex(secret: Buffer, payload: Buffer, signatureHex: string): Promise<boolean> {
  if (!HEX_SIGNATURE.test(signatureHex)) return false;

  return native.verifyHmacSha256(secret, payload, Buffer.from(signatureHex, "hex"));
}

/** Verifies a base64-encoded signature (Shopify). Rejects anything that is not a canonical 32-byte base64 value. */
export async function verifyHmacSha256Base64(secret: Buffer, payload: Buffer, signatureB64: string): Promise<boolean> {
  if (!BASE64_SIGNATURE.test(signatureB64)) return false;

  const signature = Buffer.from(signatureB64, "base64");

  if (signature.length !== SIGNATURE_BYTES) return false;

  return native.verifyHmacSha256(secret, payload, signature);
}

export async function hashSha256(payload: Buffer): Promise<Buffer> {
  return native.hashSha256(payload);
}

export async function hashSha256Hex(payload: Buffer): Promise<string> {
  return (await native.hashSha256(payload)).toString("hex");
}

/** For fixtures and operator tooling; the gateway only verifies. */
export async function signHmacSha256(secret: Buffer, payload: Buffer): Promise<Buffer> {
  return native.signHmacSha256(secret, payload);
}

export async function signHmacSha256Hex(secret: Buffer, payload: Buffer): Promise<string> {
  return (await native.signHmacSha256(secret, payload)).toString("hex");
}

export type { NativeCryptoBinding } from "./native";
