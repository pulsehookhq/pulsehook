import { verifyHmacSha256Hex } from "@pulsehook/crypto-rust";
import { type VerificationInput, type VerificationResult, type WebhookVerifier, HttpHeader } from "@pulsehook/core";
import { firstHeader } from "./header-utils";

const SIGNATURE_HEADER = HttpHeader.XPulsehookSignature;
const EVENT_ID_HEADER = HttpHeader.XPulsehookEventId;
const EVENT_TYPE_HEADER = HttpHeader.XPulsehookEventType;
const PREFIX = "sha256=";

/**
 * Verifier for arbitrary/custom webhook sources that don't match a named
 * provider (spec §6: "must support configurable providers rather than
 * hardcoding one vendor"). Expects `X-PulseHook-Signature: sha256=<hex>`
 * computed as HMAC-SHA256(secret, rawBody).
 */
export class GenericHmacVerifier implements WebhookVerifier {
  supports(provider: string): boolean {
    return provider === "generic";
  }

  async verify(input: VerificationInput): Promise<VerificationResult> {
    const header = firstHeader(input.headers, SIGNATURE_HEADER);

    if (!header || !header.startsWith(PREFIX)) {
      return { valid: false, externalEventId: null, eventType: null, reason: "missing or malformed signature header" };
    }

    const signatureHex = header.slice(PREFIX.length);
    const valid = await verifyHmacSha256Hex(input.secret, input.rawBody, signatureHex);

    return {
      valid,
      externalEventId: firstHeader(input.headers, EVENT_ID_HEADER),
      eventType: firstHeader(input.headers, EVENT_TYPE_HEADER),
      reason: valid ? undefined : "signature mismatch",
    };
  }
}
