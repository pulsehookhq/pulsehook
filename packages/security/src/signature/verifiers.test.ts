import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signHmacSha256Hex } from "@pulsehook/crypto-rust";
import { GenericHmacVerifier } from "./generic-hmac-verifier";
import { GitHubVerifier } from "./github-verifier";
import { StripeVerifier } from "./stripe-verifier";
import { ShopifyVerifier } from "./shopify-verifier";
import { WebhookVerifierRegistry, UnsupportedProviderError, defaultVerifiers } from "./verifier-registry";

const secret = randomBytes(32);
const body = Buffer.from(JSON.stringify({ id: "evt_123", type: "payment.succeeded" }), "utf8");

describe("GenericHmacVerifier", () => {
  const verifier = new GenericHmacVerifier();

  it("supports only 'generic'", () => {
    expect(verifier.supports("generic")).toBe(true);
    expect(verifier.supports("github")).toBe(false);
  });

  it("accepts a correctly signed request", async () => {
    const sig = await signHmacSha256Hex(secret, body);

    const result = await verifier.verify({
      provider: "generic",
      rawBody: body,
      secret,
      headers: {
        "x-pulsehook-signature": `sha256=${sig}`,
        "x-pulsehook-event-id": "abc-123",
        "x-pulsehook-event-type": "order.created",
      },
    });

    expect(result.valid).toBe(true);
    expect(result.externalEventId).toBe("abc-123");
    expect(result.eventType).toBe("order.created");
  });

  it("rejects a tampered body", async () => {
    const sig = await signHmacSha256Hex(secret, body);

    const result = await verifier.verify({
      provider: "generic",
      rawBody: Buffer.from("tampered"),
      secret,
      headers: { "x-pulsehook-signature": `sha256=${sig}` },
    });

    expect(result.valid).toBe(false);
  });

  it("rejects when signature header is missing", async () => {
    const result = await verifier.verify({ provider: "generic", rawBody: body, secret, headers: {} });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/missing/);
  });
});

describe("GitHubVerifier", () => {
  const verifier = new GitHubVerifier();

  it("accepts a correctly signed request and reads GitHub headers", async () => {
    const sig = await signHmacSha256Hex(secret, body);

    const result = await verifier.verify({
      provider: "github",
      rawBody: body,
      secret,
      headers: {
        "x-hub-signature-256": `sha256=${sig}`,
        "x-github-event": "push",
        "x-github-delivery": "delivery-1",
      },
    });

    expect(result.valid).toBe(true);
    expect(result.eventType).toBe("push");
    expect(result.externalEventId).toBe("delivery-1");
  });

  it("rejects wrong secret", async () => {
    const sig = await signHmacSha256Hex(randomBytes(32), body);

    const result = await verifier.verify({
      provider: "github",
      rawBody: body,
      secret,
      headers: { "x-hub-signature-256": `sha256=${sig}` },
    });

    expect(result.valid).toBe(false);
  });
});

describe("StripeVerifier", () => {
  it("accepts a correctly signed request within the tolerance window", async () => {
    const verifier = new StripeVerifier();
    const t = Math.floor(Date.now() / 1000);
    const signedPayload = Buffer.concat([Buffer.from(`${t}.`), body]);
    const sig = await signHmacSha256Hex(secret, signedPayload);

    const result = await verifier.verify({
      provider: "stripe",
      rawBody: body,
      secret,
      headers: { "stripe-signature": `t=${t},v1=${sig}` },
    });

    expect(result.valid).toBe(true);
    expect(result.externalEventId).toBe("evt_123");
    expect(result.eventType).toBe("payment.succeeded");
  });

  it("rejects a signature outside the tolerance window (replay defense)", async () => {
    const verifier = new StripeVerifier(300);
    const oldT = Math.floor(Date.now() / 1000) - 10_000;
    const signedPayload = Buffer.concat([Buffer.from(`${oldT}.`), body]);
    const sig = await signHmacSha256Hex(secret, signedPayload);

    const result = await verifier.verify({
      provider: "stripe",
      rawBody: body,
      secret,
      headers: { "stripe-signature": `t=${oldT},v1=${sig}` },
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/tolerance/);
  });

  it("accepts when at least one of multiple v1 signatures matches (Stripe key rotation)", async () => {
    const verifier = new StripeVerifier();
    const t = Math.floor(Date.now() / 1000);
    const signedPayload = Buffer.concat([Buffer.from(`${t}.`), body]);
    const correctSig = await signHmacSha256Hex(secret, signedPayload);
    const wrongSig = await signHmacSha256Hex(randomBytes(32), signedPayload);

    const result = await verifier.verify({
      provider: "stripe",
      rawBody: body,
      secret,
      headers: { "stripe-signature": `t=${t},v1=${wrongSig},v1=${correctSig}` },
    });

    expect(result.valid).toBe(true);
  });
});

describe("ShopifyVerifier", () => {
  const verifier = new ShopifyVerifier();

  it("accepts a correctly signed request using base64 signature", async () => {
    const digestHex = await signHmacSha256Hex(secret, body);
    const base64Sig = Buffer.from(digestHex, "hex").toString("base64");

    const result = await verifier.verify({
      provider: "shopify",
      rawBody: body,
      secret,
      headers: {
        "x-shopify-hmac-sha256": base64Sig,
        "x-shopify-topic": "orders/create",
        "x-shopify-webhook-id": "wh-1",
      },
    });

    expect(result.valid).toBe(true);
    expect(result.eventType).toBe("orders/create");
    expect(result.externalEventId).toBe("wh-1");
  });

  it("rejects a malformed (non-32-byte) signature", async () => {
    const result = await verifier.verify({
      provider: "shopify",
      rawBody: body,
      secret,
      headers: { "x-shopify-hmac-sha256": Buffer.from("short").toString("base64") },
    });

    expect(result.valid).toBe(false);
  });
});

describe("WebhookVerifierRegistry", () => {
  it("dispatches to the matching provider verifier", async () => {
    const registry = new WebhookVerifierRegistry(defaultVerifiers());
    const sig = await signHmacSha256Hex(secret, body);

    const result = await registry.verify({
      provider: "github",
      rawBody: body,
      secret,
      headers: { "x-hub-signature-256": `sha256=${sig}` },
    });

    expect(result.valid).toBe(true);
  });

  it("throws UnsupportedProviderError for an unregistered provider", async () => {
    const registry = new WebhookVerifierRegistry(defaultVerifiers());

    await expect(registry.verify({ provider: "unknown-provider", rawBody: body, secret, headers: {} })).rejects.toThrow(
      UnsupportedProviderError,
    );
  });

  it("reports supports() accurately", () => {
    const registry = new WebhookVerifierRegistry(defaultVerifiers());

    expect(registry.supports("github")).toBe(true);
    expect(registry.supports("stripe")).toBe(true);
    expect(registry.supports("shopify")).toBe(true);
    expect(registry.supports("generic")).toBe(true);
    expect(registry.supports("nope")).toBe(false);
  });
});
