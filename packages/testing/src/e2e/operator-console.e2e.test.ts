import { spawn, type ChildProcess } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitFor } from "../index";
import { startStack, type Json, type Stack } from "./harness";

/**
 * The operator console, rendered by the production dashboard build (Next.js
 * standalone server) against the open build: sign-in with a key, the
 * overview, tenants, a tenant's events, sources, targets and dead letters,
 * an event's attempts, and system health.
 */

const SERVER = path.resolve(__dirname, "../../../../apps/dashboard/.next/standalone/apps/dashboard/server.js");

const SESSION_SECRET = randomBytes(32);

/** The dashboard's cookie format (apps/dashboard/lib/seal.ts): v1.<iv>.<ciphertext>.<tag>, AES-256-GCM. */
function sealSession(token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", SESSION_SECRET, iv);
  const body = JSON.stringify({ v: token, exp: Date.now() + 60 * 60 * 1000 });
  const ct = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);

  return ["v1", iv.toString("base64url"), ct.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(
    ".",
  );
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();

    srv.once("error", reject);

    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;

      srv.close(() => resolve(port));
    });
  });
}

describe("dashboard: operator console (Next.js production build, open build)", () => {
  let stack: Stack;
  let dashboard: ChildProcess;
  let dashboardUrl: string;
  const output: string[] = [];
  let tenant: Json;
  let eventId: string;
  let signingSecret: string;
  let apiKey: string;

  async function page(pathname: string, token: string | null) {
    const res = await fetch(`${dashboardUrl}${pathname}`, {
      redirect: "manual",
      headers: token ? { cookie: `pulsehook_session=${sealSession(token)}` } : {},
    });

    // React separates adjacent text nodes with empty comments; drop them so text can be matched as displayed.
    const html = (await res.text()).replaceAll("<!-- -->", "");

    for (const secret of [stack.secrets.adminApiKey, signingSecret, apiKey].filter(Boolean)) {
      expect(html.includes(secret), `a secret leaked into ${pathname}`).toBe(false);
    }

    expect(html, pathname).not.toContain("Application error");

    return { status: res.status, location: res.headers.get("location"), html };
  }

  beforeAll(async () => {
    if (!existsSync(SERVER)) throw new Error(`Build the dashboard first (pnpm build): ${SERVER} is missing`);

    const port = await freePort();

    dashboardUrl = `http://127.0.0.1:${port}`;
    stack = await startStack("postgresql");

    dashboard = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        NODE_ENV: "production",
        PORT: String(port),
        HOSTNAME: "127.0.0.1",
        PULSEHOOK_API_URL: stack.baseUrl,
        DASHBOARD_SESSION_SECRET: SESSION_SECRET.toString("base64"),
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    dashboard.stdout?.on("data", (d: Buffer) => output.push(d.toString()));
    dashboard.stderr?.on("data", (d: Buffer) => output.push(d.toString()));

    await waitFor(
      async () => {
        try {
          return (await fetch(`${dashboardUrl}/healthz`)).ok;
        } catch {
          return false;
        }
      },
      { description: "dashboard server ready", timeoutMs: 60_000 },
    );

    stack.downstream.script("/console", [{ status: 200 }]);
    const s = await stack.scenario("Console Tenant", stack.downstream.url("/console"));

    tenant = s.tenant;
    signingSecret = s.source.signingSecret as string;
    const accepted = await s.send({ order: 42 }, { eventId: "console-evt-1" });

    expect(accepted.status).toBe(202);
    eventId = accepted.body.eventId as string;

    await waitFor(async () => (await stack.http("GET", `/api/v1/events/${eventId}`)).body.status === "delivered", {
      description: "the console's event delivered",
    });

    const key = await stack.http("POST", `/api/v1/organizations/${tenant.id}/api-keys`, {
      body: { name: "console", scopes: ["organization:read", "events:read", "sources:read", "targets:read"] },
    });

    expect(key.status).toBe(201);
    apiKey = key.body.key as string;
  }, 240_000);

  afterAll(async () => {
    dashboard?.kill("SIGTERM");
    await stack?.stop();
  });

  it("sends a visitor without a session to the key sign-in", async () => {
    const res = await page("/tenants", null);

    expect(res.status).toBe(307);
    expect(res.location).toContain("/login?next=%2Ftenants");

    const login = await page("/login", null);

    expect(login.status).toBe(200);
    expect(login.html).toContain("API key");
    expect(login.html).not.toContain("Create an account");
  });

  it("shows an operator the overview, the tenants and system health", async () => {
    const home = await page("/", stack.secrets.adminApiKey);

    expect(home.status).toBe(200);
    expect(home.html).toContain("Operator overview");
    expect(home.html).toContain("Console Tenant");

    const tenants = await page("/tenants", stack.secrets.adminApiKey);

    expect(tenants.status).toBe(200);
    expect(tenants.html).toContain("Console Tenant");

    const health = await page("/health", stack.secrets.adminApiKey);

    expect(health.status).toBe(200);
  });

  it("shows a tenant's events, sources, targets and dead letters, and an event's attempts", async () => {
    const t = `/t/${tenant.id}`;
    const events = await page(`${t}/events`, stack.secrets.adminApiKey);

    expect(events.status).toBe(200);
    expect(events.html).toContain(eventId);

    for (const tab of ["sources", "targets", "dlq"]) {
      expect((await page(`${t}/${tab}`, stack.secrets.adminApiKey)).status, tab).toBe(200);
    }

    const event = await page(`/events/${eventId}`, stack.secrets.adminApiKey);

    expect(event.status).toBe(200);
    expect(event.html).toContain("delivered");
  });

  it("lands a customer API key in its own organization", async () => {
    const home = await page("/", apiKey);

    expect(home.status).toBe(307);
    expect(home.location).toContain(`/t/${tenant.id}/events`);

    const events = await page(`/t/${tenant.id}/events`, apiKey);

    expect(events.status).toBe(200);
    expect(events.html).toContain(eventId);
  });

  it("has none of the account, organization or platform pages", async () => {
    for (const path of ["/signup", "/org", "/platform", "/account/security", "/forgot-password"]) {
      expect((await page(path, stack.secrets.adminApiKey)).status, path).toBe(404);
    }
  });
});
