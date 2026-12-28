/**
 * Provider-agnostic webhook signature verification contract (spec §6).
 * Concrete implementations (generic HMAC, GitHub, Stripe, Shopify style
 * verifiers) live in @pulsehook/security and are selected by `provider`.
 */
export interface VerificationInput {
  provider: string;
  /** Raw, unparsed request body bytes — signatures must be computed over the exact bytes received. */
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
  secret: Buffer;
}

export interface VerificationResult {
  valid: boolean;
  /** Provider-reported event id, if the provider's headers carry one (used for idempotency-key derivation). */
  externalEventId: string | null;
  /** Provider-reported event type, if available in headers rather than body. */
  eventType: string | null;
  reason?: string;
}

export interface WebhookVerifier {
  supports(provider: string): boolean;
  verify(input: VerificationInput): Promise<VerificationResult>;
}
