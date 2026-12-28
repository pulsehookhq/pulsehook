import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { PulseHookMetrics } from "@pulsehook/observability";
import { startHealthServer } from "./health-server";

describe("worker health server", () => {
  let server: Server | null = null;

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });

  const start = async (token: string | null) => {
    server = await startHealthServer(
      0,
      { ready: async () => ({ ready: true, checks: { database: true } }) },
      new PulseHookMetrics("worker-test", { collectDefaults: false }),
      token,
    );

    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it("serves /metrics openly when no token is configured (development)", async () => {
    const base = await start(null);

    expect((await fetch(`${base}/metrics`)).status).toBe(200);
  });

  it("requires the bearer token on /metrics when one is configured, and never on liveness or readiness", async () => {
    const token = "worker-metrics-token-0123456789";
    const base = await start(token);

    expect((await fetch(`${base}/metrics`)).status).toBe(401);
    expect((await fetch(`${base}/metrics`, { headers: { authorization: "Bearer wrong-token" } })).status).toBe(401);
    expect((await fetch(`${base}/metrics`, { headers: { authorization: token } })).status).toBe(401); // no "Bearer"
    const ok = await fetch(`${base}/metrics`, { headers: { authorization: `Bearer ${token}` } });

    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("pulsehook_");
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/ready`)).status).toBe(200);
  });
});
