import * as http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SsrfBlockedError } from "@pulsehook/core";
import { ssrfSafeRequest } from "./outbound-client";
import { OutboundConnectionPool } from "./outbound-pool";
import type { DnsResolver } from "./ssrf";

/**
 * Real sockets against a local server: what matters is how many TCP connections the server sees, and that the
 * pool never lets a request skip validation or reach an address that was not validated for it.
 */
describe("OutboundConnectionPool", () => {
  let server: http.Server;
  let port: number;
  let connections: Socket[];
  let pool: OutboundConnectionPool;

  beforeEach(async () => {
    connections = [];

    server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/ok" });
        res.end();

        return;
      }

      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });

    server.on("connection", (s) => connections.push(s));
    // All of 127/8, so a second loopback address can stand in for "DNS now answers differently".
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    port = (server.address() as AddressInfo).port;
    // One connection per pool makes reuse deterministic (undici may add a second socket for back-to-back requests).
    pool = new OutboundConnectionPool({ keepAliveMs: 5_000, idleMs: 30_000, connectionsPerPool: 1 });
  });

  afterEach(async () => {
    await pool.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const policy = {
    allowHttp: true,
    allowPrivateNetwork: true,
    maxRedirects: 3,
    connectTimeoutMs: 2000,
    headersTimeoutMs: 2000,
    requestTimeoutMs: 2000,
    maxResponseBytes: 65536,
  };

  const get = (path: string, withPool: boolean, resolver?: DnsResolver, host = "127.0.0.1") =>
    ssrfSafeRequest(
      `http://${host}:${port}${path}`,
      { ...policy, method: "GET", ...(withPool ? { pool } : {}) },
      resolver,
    );

  it("reuses one connection for sequential requests to the same origin and address", async () => {
    for (let i = 0; i < 5; i++) expect((await get("/ok", true)).statusCode).toBe(200);

    expect(connections).toHaveLength(1);
    expect(pool.size).toBe(1);
  });

  it("opens a connection per request without a pool (the previous behaviour)", async () => {
    for (let i = 0; i < 3; i++) expect((await get("/ok", false)).statusCode).toBe(200);

    expect(connections).toHaveLength(3);
  });

  it("uses a new pool, and a new connection, when the same hostname resolves to a different address", async () => {
    let address = "127.0.0.1";
    const resolver: DnsResolver = async () => [{ address, family: 4 }];

    await get("/ok", true, resolver, "hook.example.test");
    address = "127.0.0.2";
    await get("/ok", true, resolver, "hook.example.test");
    await get("/ok", true, resolver, "hook.example.test");
    expect(pool.size).toBe(2);
    expect(connections).toHaveLength(2);
    expect(connections.map((s) => s.localAddress)).toEqual(expect.arrayContaining(["127.0.0.1", "127.0.0.2"]));
  });

  it("never reaches the pool, or the network, for an address policy blocks, even when a pooled connection to the host exists", async () => {
    const resolver: DnsResolver = async () => [{ address: "127.0.0.1", family: 4 }];

    await get("/ok", true, resolver, "hook.example.test");
    expect(pool.size).toBe(1);
    // The same origin now resolves to cloud metadata: refused before any pool lookup.
    const blocked: DnsResolver = async () => [{ address: "169.254.169.254", family: 4 }];

    await expect(get("/ok", true, blocked, "hook.example.test")).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(pool.size).toBe(1);
    expect(connections).toHaveLength(1);
  });

  it("re-validates a redirect target and pools each hop separately", async () => {
    const res = await get("/redirect", true);

    expect(res.redirectCount).toBe(1);
    expect(res.statusCode).toBe(200);
    expect(connections).toHaveLength(1); // same origin: the second hop reuses the first hop's connection
  });

  it("recovers when the server drops an idle pooled connection", async () => {
    await get("/ok", true);

    for (const s of connections) s.destroy();

    await new Promise((r) => setTimeout(r, 50));
    expect((await get("/ok", true)).statusCode).toBe(200);
  });

  it("bounds parallel connections to the pool size and reuses them afterwards", async () => {
    const wide = new OutboundConnectionPool({ connectionsPerPool: 3 });
    const request = () => ssrfSafeRequest(`http://127.0.0.1:${port}/ok`, { ...policy, method: "GET", pool: wide });

    await Promise.all(Array.from({ length: 12 }, request));
    const afterBurst = connections.length;

    expect(afterBurst).toBeLessThanOrEqual(3);

    for (let i = 0; i < 6; i++) await request();

    expect(connections.length).toBeLessThanOrEqual(3);
    await wide.close();
  });

  it("closes pools that have been idle, and evicts the least recently used beyond the limit", async () => {
    let now = 1_000_000;
    const small = new OutboundConnectionPool({ maxPools: 2, idleMs: 10_000 }, () => now);
    const url = (h: string) => new URL(`http://${h}:${port}/`);

    small.acquire(url("a.test"), "127.0.0.1", 1000);
    now += 1;
    small.acquire(url("b.test"), "127.0.0.1", 1000);
    now += 1;
    small.acquire(url("a.test"), "127.0.0.1", 1000); // a is now the most recently used
    now += 1;
    small.acquire(url("c.test"), "127.0.0.1", 1000); // evicts b
    expect(small.size).toBe(2);
    now += 20_000;
    expect(await small.sweep()).toBe(2);
    expect(small.size).toBe(0);
    await small.close();
  });
});
