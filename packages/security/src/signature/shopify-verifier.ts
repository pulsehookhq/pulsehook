import { verifyHmacSha256Base64 } from "@pulsehook/crypto-rust";
import type { VerificationInput, VerificationResult, WebhookVerifier } from "@pulsehook/core";
import { firstHeader } from "./header-utils";

const SIGNATURE_HEADER = "x-shopify-hmac-sha256";
const TOPIC_HEADER = "x-shopify-topic";
const WEBHOOK_ID_HEADER = "x-shopify-webhook-id";

/** Shopify webhook verifier: `X-Shopify-Hmac-SHA256` is base64 (not hex) HMAC-SHA256 over the raw body. */
export class ShopifyVerifier implements WebhookVerifier {
  supports(provider: string): boolean {
    return provider === "shopify";
  }

  async verify(input: VerificationInput): Promise<VerificationResult> {
    const header = firstHeader(input.headers, SIGNATURE_HEADER);

    if (!header) {
      return { valid: false, externalEventId: null, eventType: null, reason: "missing X-Shopify-Hmac-SHA256 header" };
    }

    // Strict: only a canonical 44-char base64 encoding of a 32-byte digest is
    // accepted (Buffer.from would silently truncate garbage instead of failing).
    const valid = await verifyHmacSha256Base64(input.secret, input.rawBody, header);

    return {
      valid,
      externalEventId: firstHeader(input.headers, WEBHOOK_ID_HEADER),
      eventType: firstHeader(input.headers, TOPIC_HEADER),
      reason: valid ? undefined : "signature mismatch",
    };
  }
}
