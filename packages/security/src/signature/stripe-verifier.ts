import { verifyHmacSha256Hex } from "@pulsehook/crypto-rust";
import { type VerificationInput, type VerificationResult, type WebhookVerifier, MS_PER_SECOND } from "@pulsehook/core";
import { firstHeader } from "./header-utils";

const SIGNATURE_HEADER = "stripe-signature";
/** Stripe recommends rejecting signatures older than this to limit the window a captured (but validly-signed) request could be replayed in. This is defense-in-depth on top of, not a substitute for, idempotency-key deduplication. */
const DEFAULT_TOLERANCE_SECONDS = 300;

interface ParsedStripeHeader {
  timestamp: number;
  signatures: string[];
}

function parseStripeSignatureHeader(header: string): ParsedStripeHeader | null {
  const parts = header.split(",").map((p) => p.trim());
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of parts) {
    const [key, value] = part.split("=", 2);

    if (key === "t" && value) timestamp = Number.parseInt(value, 10);

    if (key === "v1" && value) signatures.push(value);
  }

  if (timestamp === null || Number.isNaN(timestamp) || signatures.length === 0) return null;

  return { timestamp, signatures };
}

/** Stripe webhook verifier: `Stripe-Signature: t=<unix ts>,v1=<hex>[,v1=<hex>...]`, signed payload is `${t}.${rawBody}`. */
export class StripeVerifier implements WebhookVerifier {
  constructor(private readonly toleranceSeconds: number = DEFAULT_TOLERANCE_SECONDS) {}

  supports(provider: string): boolean {
    return provider === "stripe";
  }

  async verify(input: VerificationInput): Promise<VerificationResult> {
    const header = firstHeader(input.headers, SIGNATURE_HEADER);

    if (!header) {
      return { valid: false, externalEventId: null, eventType: null, reason: "missing Stripe-Signature header" };
    }

    const parsed = parseStripeSignatureHeader(header);

    if (!parsed) {
      return { valid: false, externalEventId: null, eventType: null, reason: "malformed Stripe-Signature header" };
    }

    const nowSeconds = Math.floor(Date.now() / MS_PER_SECOND);

    if (Math.abs(nowSeconds - parsed.timestamp) > this.toleranceSeconds) {
      return {
        valid: false,
        externalEventId: null,
        eventType: null,
        reason: "signature timestamp outside tolerance window",
      };
    }

    const signedPayload = Buffer.concat([Buffer.from(`${parsed.timestamp}.`, "utf8"), input.rawBody]);

    let valid = false;

    for (const candidate of parsed.signatures) {
      // eslint-disable-next-line no-await-in-loop
      if (await verifyHmacSha256Hex(input.secret, signedPayload, candidate)) {
        valid = true;
        break;
      }
    }

    const { externalEventId, eventType } = safeParseStripeBody(input.rawBody);

    return { valid, externalEventId, eventType, reason: valid ? undefined : "signature mismatch" };
  }
}

function safeParseStripeBody(rawBody: Buffer): { externalEventId: string | null; eventType: string | null } {
  try {
    const parsed = JSON.parse(rawBody.toString("utf8")) as { id?: unknown; type?: unknown };

    return {
      externalEventId: typeof parsed.id === "string" ? parsed.id : null,
      eventType: typeof parsed.type === "string" ? parsed.type : null,
    };
  } catch {
    return { externalEventId: null, eventType: null };
  }
}
