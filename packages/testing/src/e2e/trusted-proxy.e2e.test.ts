import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStack, type Json, type Stack } from "./harness";

/**
 * TRUST_PROXY: with the hop in front of the API trusted (here the test client
 * on loopback, standing in for a TLS proxy or the console), the API records the
 * client address that hop reports, not the hop's own address.
 */
describe("trusted proxy (PostgreSQL + Redis, TRUST_PROXY=loopback)", () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack("postgresql", { TRUST_PROXY: "loopback" });
  }, 240_000);

  afterAll(async () => {
    await stack?.stop();
  });

  async function createdFrom(forwardedFor: string): Promise<Json | undefined> {
    const created = await stack.http("POST", "/api/v1/tenants", {
      body: { name: `forwarded-${forwardedFor}` },
      headers: { "x-forwarded-for": forwardedFor },
    });

    expect(created.status).toBe(201);

    const audit = await stack.http("GET", `/api/v1/organizations/${created.body.id}/audit-logs`);

    return (audit.body.items as Json[]).find((e) => e.action === "organization.created");
  }

  it("records the client address the trusted hop reports", async () => {
    expect((await createdFrom("203.0.113.7"))?.ipAddress).toBe("203.0.113.7");
  });

  it("takes the last untrusted address in a longer chain, so a client cannot prepend its own", async () => {
    expect((await createdFrom("198.51.100.99, 203.0.113.8"))?.ipAddress).toBe("203.0.113.8");
  });
});
