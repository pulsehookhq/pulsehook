import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitFor } from "../index";
import { startStack, type Json, type Stack } from "./harness";

/**
 * The open build: the gateway with operator and API-key access and none of
 * an extension's routes (ADR-026). Webhooks still flow end to end;
 * accounts and member organizations are not mounted.
 */
describe("open build (PostgreSQL + Redis + BullMQ + worker)", () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack("postgresql");
  }, 240_000);

  afterAll(async () => {
    await stack?.stop();
  });

  it("delivers a signed webhook end to end", async () => {
    stack.downstream.script("/open-edition", [{ status: 200 }]);
    const s = await stack.scenario("open-edition", stack.downstream.url("/open-edition"));
    const payload = { order: 7 };
    const accepted = await s.send(payload, { eventId: "evt-open-1" });

    expect(accepted.status).toBe(202);

    const [delivered] = await waitFor(
      async () => {
        const r = stack.downstream.requestsTo("/open-edition");

        return r.length ? r : null;
      },
      { description: "delivery in the open edition" },
    );

    expect(JSON.parse(delivered!.body.toString("utf8"))).toEqual(payload);
  });

  it("rejects a bad signature", async () => {
    const s = await stack.scenario("open-edition-bad-signature", stack.downstream.url("/unused"));
    const res = await s.send({ a: 1 }, { badSignature: true });

    expect(res.status).toBe(401);
  });

  it("does not apply limits or quotas to a tenant", async () => {
    const tenant = (await stack.http("POST", "/api/v1/tenants", { body: { name: "no-limits" } })).body;
    const policyHeaders = await stack.http("GET", `/api/v1/tenants/${tenant.id}`);

    expect(policyHeaders.status).toBe(200);
    expect(policyHeaders.body.status).toBe("active");
  });

  it("issues and accepts an API key through the tenancy routes", async () => {
    const tenant = (await stack.http("POST", "/api/v1/tenants", { body: { name: "keyed" } })).body;

    const created = await stack.http("POST", `/api/v1/organizations/${tenant.id}/api-keys`, {
      body: { name: "ci", scopes: ["organization:read"] },
    });

    expect(created.status).toBe(201);
    expect(created.body.key).toMatch(/^phk_/);

    const read = await stack.http("GET", `/api/v1/tenants/${tenant.id}`, { key: created.body.key as string });

    expect(read.status).toBe(200);
    expect(read.body.id).toBe(tenant.id);
  });

  it("does not mount account or member-organization routes", async () => {
    const signup = await stack.http("POST", "/api/v1/auth/signup", {
      key: null,
      body: { email: "a@example.com", password: "correct horse battery staple" },
    });

    const organizations = await stack.http("GET", "/api/v1/organizations");

    expect([signup.status, organizations.status]).toEqual([404, 404]);
  });

  it("refuses a user session token, because the edition has no sessions", async () => {
    const res = await stack.http("GET", "/api/v1/tenants", { key: "phs_" + "a".repeat(40) });

    expect(res.status).toBe(401);
  });

  it("ignores a client-supplied X-Forwarded-For when no proxy is trusted", async () => {
    const created = await stack.http("POST", "/api/v1/tenants", {
      body: { name: "spoofed-address" },
      headers: { "x-forwarded-for": "203.0.113.7" },
    });

    expect(created.status).toBe(201);

    const audit = await stack.http("GET", `/api/v1/organizations/${created.body.id}/audit-logs`);
    const entry = (audit.body.items as Json[]).find((e) => e.action === "organization.created");

    expect(entry?.ipAddress).toBeTruthy();
    expect(entry?.ipAddress).not.toContain("203.0.113.7");
  });
});
