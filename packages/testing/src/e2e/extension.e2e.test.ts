import { Client as PgClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitFor } from "../index";
import { startStack, type Json, type Stack } from "./harness";
import type * as SampleModule from "./sample-extension";

/**
 * The sample is loaded as compiled by tsc (the package's `test:integration`
 * builds first): Nest's OpenAPI explorer needs the decorator metadata that
 * tsc emits and vitest's transform doesn't.
 */
const COMPILED_SAMPLE = "../../dist/e2e/sample-extension.js";

/**
 * Every extension seam, exercised by a test-only extension with no product
 * behind it (ADR-027): the migration step, a limits provider, a quota gate,
 * routes with their own permissions, members and sessions, open audit and
 * control-event names, the facts reader from a scheduled job, and a raw-body
 * route.
 */
describe("extension seams (PostgreSQL + Redis + BullMQ + worker)", () => {
  let stack: Stack;
  let state: SampleModule.SampleState;
  let quota: number;
  let runtimeRole: string;

  beforeAll(async () => {
    const { createSampleExtension, SAMPLE_QUOTA, SAMPLE_RUNTIME_ROLE } = (await import(
      COMPILED_SAMPLE
    )) as typeof SampleModule;

    const sample = createSampleExtension();

    quota = SAMPLE_QUOTA;
    runtimeRole = SAMPLE_RUNTIME_ROLE;

    state = sample.state;
    stack = await startStack("postgresql", {}, { api: sample.api, worker: sample.worker, migrate: sample.migrate });
  }, 240_000);

  afterAll(async () => {
    await stack?.stop();
  });

  const tenant = async (name: string): Promise<Json> =>
    (await stack.http("POST", "/api/v1/tenants", { body: { name: `${name}-${Date.now()}` } })).body;

  it("runs the extension's migration after the gateway's and before the API, and starts its worker side", () => {
    expect(state.migrated).toEqual({ driver: "postgresql" });
    expect(state.seededAfterMigrate).toBe(true);
    expect(state.workerStarted).toBe(true);
  });

  it("builds the extension's platform only after its seed has finished", () => {
    expect(state.platformBuiltAfterSeed).toBe(true);
  });

  it("runs the gateway as the role the migration hands it, which cannot read the extension's tables", async () => {
    expect(new URL(stack.config.database.url).username).toBe(runtimeRole);
    expect(new URL(stack.databaseUrl).username).not.toBe(runtimeRole);

    const pg = new PgClient({ connectionString: stack.config.database.url });

    await pg.connect();

    try {
      await expect(pg.query("SELECT count(*) FROM tenants")).resolves.toBeDefined();
      await expect(pg.query("SELECT * FROM sample.marks")).rejects.toMatchObject({ code: "42501" });
      await expect(pg.query("SELECT * FROM _prisma_migrations")).rejects.toMatchObject({ code: "42501" });
      await expect(pg.query("CREATE TABLE intruder (id int)")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await pg.end();
    }
  });

  it("enforces the provider's caps and switches", async () => {
    stack.downstream.script("/capped", [{ status: 200 }]);
    const s = await stack.scenario(`capped-${Date.now()}`, stack.downstream.url("/capped"));

    const second = await stack.http("POST", `/api/v1/tenants/${s.tenant.id}/targets`, {
      body: { name: "second", destinationUrl: stack.downstream.url("/capped") },
    });

    expect(second.status).toBe(402);
    expect(second.body.error.code).toBe("LIMIT_EXCEEDED");

    const sent = await s.send({ n: 1 }, { eventId: "capped-1" });

    const replay = await stack.http("POST", `/api/v1/events/${sent.body.eventId}/replay`, {
      body: { targetId: s.target.id },
    });

    expect(replay.status).toBe(402);
    expect(replay.body.error.code).toBe("FEATURE_NOT_AVAILABLE");
  });

  it("answers a blocked organization's webhooks with the provider's response", async () => {
    const s = await stack.scenario(`blocked-${Date.now()}`, stack.downstream.url("/blocked"));
    const res = await s.send({ n: 1 }, { eventId: "blocked-1" });

    expect(res.status).toBe(451);
    expect(res.body.error.code).toBe("SAMPLE_BLOCKED");
  });

  it("refuses webhooks once the quota gate says the allowance is used", async () => {
    stack.downstream.script("/quota", [{ status: 200 }]);
    const s = await stack.scenario(`quota-${Date.now()}`, stack.downstream.url("/quota"));
    const statuses: number[] = [];

    for (let i = 0; i <= quota; i++) statuses.push((await s.send({ i }, { eventId: `quota-${i}` })).status);

    expect(statuses).toEqual([...Array<number>(quota).fill(202), 429]);
  });

  it("checks the extension's permissions for operators and API-key scopes", async () => {
    const org = await tenant("reports");
    const reports = `/api/v1/sample/organizations/${org.id}/reports`;

    expect((await stack.http("GET", reports)).status).toBe(200);

    const key = await stack.http("POST", `/api/v1/organizations/${org.id}/api-keys`, {
      body: { name: "reports", scopes: ["reports:read"] },
    });

    expect(key.status).toBe(201);
    expect((await stack.http("GET", reports, { key: key.body.key as string })).status).toBe(200);
    expect((await stack.http("POST", reports, { key: key.body.key as string })).status).toBe(403);

    for (const scopes of [["reports:write"], ["unknown:read"]]) {
      const refused = await stack.http("POST", `/api/v1/organizations/${org.id}/api-keys`, {
        body: { name: "refused", scopes },
      });

      expect(refused.status).toBe(400);
    }
  });

  it("authenticates the extension's users and grants what their role grants", async () => {
    const org = await tenant("members");
    const other = await tenant("members-other");

    state.members.set(`${org.id}:alice`, "reporter");
    const alice = "phs_sample_alice";

    expect((await stack.http("GET", `/api/v1/sample/organizations/${org.id}/reports`, { key: alice })).status).toBe(
      200,
    );

    expect((await stack.http("GET", `/api/v1/tenants/${org.id}/events`, { key: alice })).status).toBe(200);

    expect((await stack.http("POST", `/api/v1/sample/organizations/${org.id}/reports`, { key: alice })).status).toBe(
      403,
    );

    expect((await stack.http("GET", `/api/v1/sample/organizations/${other.id}/reports`, { key: alice })).status).toBe(
      404,
    );

    const me = await stack.http("GET", "/api/v1/me", { key: alice });

    expect(me.body).toEqual({ kind: "user", userId: "alice", organizations: [org.id] });
    expect((await stack.http("GET", "/api/v1/me", { key: "phs_unknown" })).status).toBe(401);
  });

  it("keeps a permission declared allowed while suspended, and refuses the gateway's mutations", async () => {
    const org = await tenant("suspended");

    expect((await stack.http("PATCH", `/api/v1/tenants/${org.id}`, { body: { status: "suspended" } })).status).toBe(
      200,
    );

    const target = await stack.http("POST", `/api/v1/tenants/${org.id}/targets`, {
      body: { name: "late", destinationUrl: stack.downstream.url("/late") },
    });

    expect(target.status).toBe(403);
    expect(target.body.error.code).toBe("ORGANIZATION_SUSPENDED");
    expect((await stack.http("POST", `/api/v1/sample/organizations/${org.id}/reports`)).status).toBe(201);
  });

  it("records the extension's own audit action and publishes its own control event", async () => {
    const org = await tenant("audited");

    expect((await stack.http("POST", `/api/v1/sample/organizations/${org.id}/reports`)).status).toBe(201);

    const logs = await stack.http("GET", `/api/v1/organizations/${org.id}/audit-logs`);
    const actions = (logs.body.items as Json[]).map((e) => e.action);

    expect(actions).toContain("report.generated");
    expect(state.published).toContain("report.changed");
  });

  it("reads events and delivery attempts through the facts reader from a scheduled job", async () => {
    stack.downstream.script("/facts", [{ status: 200 }]);
    const s = await stack.scenario(`facts-${Date.now()}`, stack.downstream.url("/facts"));

    expect((await s.send({ n: 1 }, { eventId: "facts-1" })).status).toBe(202);

    const facts = await waitFor(
      async () => {
        const f = state.facts.get(s.tenant.id as string);

        return f && f.events >= 1 && f.attempts >= 1 ? f : null;
      },
      { description: "the job to read the event and its attempt" },
    );

    expect(facts).toEqual({ events: 1, attempts: 1 });
  });

  it("keeps an extension's raw-body route as the exact bytes", async () => {
    const raw = Buffer.from('{"a": 1}', "utf8");

    const res = await stack.http("POST", "/api/v1/sample/hooks", {
      key: null,
      raw,
      headers: { "content-type": "application/json" },
    });

    expect(res.status).toBe(200);
    expect(res.body.bytes).toBe(raw.length);
  });
});
