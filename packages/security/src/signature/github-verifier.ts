import { verifyHmacSha256Hex } from "@pulsehook/crypto-rust";
import type { VerificationInput, VerificationResult, WebhookVerifier } from "@pulsehook/core";
import { firstHeader } from "./header-utils";

const SIGNATURE_HEADER = "x-hub-signature-256";
const EVENT_TYPE_HEADER = "x-github-event";
const DELIVERY_ID_HEADER = "x-github-delivery";
const PREFIX = "sha256=";

/** GitHub webhook verifier: `X-Hub-Signature-256: sha256=<hex>` over the raw request body. */
export class GitHubVerifier implements WebhookVerifier {
  supports(provider: string): boolean {
    return provider === "github";
  }

  async verify(input: VerificationInput): Promise<VerificationResult> {
    const header = firstHeader(input.headers, SIGNATURE_HEADER);

    if (!header || !header.startsWith(PREFIX)) {
      return { valid: false, externalEventId: null, eventType: null, reason: "missing X-Hub-Signature-256 header" };
    }

    const signatureHex = header.slice(PREFIX.length);
    const valid = await verifyHmacSha256Hex(input.secret, input.rawBody, signatureHex);

    return {
      valid,
      externalEventId: firstHeader(input.headers, DELIVERY_ID_HEADER),
      eventType: firstHeader(input.headers, EVENT_TYPE_HEADER),
      reason: valid ? undefined : "signature mismatch",
    };
  }
}
