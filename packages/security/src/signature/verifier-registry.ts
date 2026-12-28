import type { VerificationInput, VerificationResult, WebhookVerifier } from "@pulsehook/core";
import { GenericHmacVerifier } from "./generic-hmac-verifier";
import { GitHubVerifier } from "./github-verifier";
import { StripeVerifier } from "./stripe-verifier";
import { ShopifyVerifier } from "./shopify-verifier";

export class UnsupportedProviderError extends Error {
  constructor(public readonly provider: string) {
    super(`No webhook verifier registered for provider "${provider}"`);
    this.name = "UnsupportedProviderError";
  }
}

/**
 * Dispatches to the correct provider-specific WebhookVerifier (spec §6). New
 * providers register here without touching the ingestion controller.
 */
export class WebhookVerifierRegistry implements WebhookVerifier {
  private readonly verifiers: WebhookVerifier[];

  constructor(verifiers: WebhookVerifier[] = defaultVerifiers()) {
    this.verifiers = verifiers;
  }

  supports(provider: string): boolean {
    return this.verifiers.some((v) => v.supports(provider));
  }

  async verify(input: VerificationInput): Promise<VerificationResult> {
    const verifier = this.verifiers.find((v) => v.supports(input.provider));

    if (!verifier) {
      throw new UnsupportedProviderError(input.provider);
    }

    return verifier.verify(input);
  }
}

export function defaultVerifiers(): WebhookVerifier[] {
  return [new GitHubVerifier(), new StripeVerifier(), new ShopifyVerifier(), new GenericHmacVerifier()];
}

export { GenericHmacVerifier, GitHubVerifier, StripeVerifier, ShopifyVerifier };
