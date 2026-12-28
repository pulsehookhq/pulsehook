import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SsrfBlockedError } from "@pulsehook/core";
import { ssrfSafeRequest, RequestDeadlineError, ResponseTooLargeError } from "./outbound-client";
import type { DnsResolver } from "./ssrf";

/**
 * These tests make REAL loopback TCP connections through the pinned-connect
 * dispatcher against a local HTTP server. Because the target is 127.0.0.1
 * (normally SSRF-blocked), `allowPrivateNetwork: true` is used deliberately
 * here to exercise the delivery mechanics (redirects, size cap, pinning)
 * in isolation from the IP-blocking policy, which is covered separately in
 * ssrf.test.ts and cidr.test.ts.
 */
describe("ssrfSafeRequest", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/ok") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));

        return;
      }

      if (req.url === "/redirect-once") {
        res.writeHead(302, { location: "/ok" });
        res.end();

        return;
      }

      if (req.url === "/redirect-loop") {
        res.writeHead(302, { location: "/redirect-loop" });
        res.end();

        return;
      }

      if (req.url === "/big") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.alloc(1024, 1));

        return;
      }

      if (req.url === "/slow-headers") {
        setTimeout(() => {
          res.writeHead(200);
          res.end("late");
        }, 5000);

        return;
      }

      if (req.url === "/drip") {
        // Never finishes, but never goes quiet for long enough to trip a per-chunk timeout either.
        res.writeHead(200);
        const drip = setInterval(() => res.write("."), 50);

        res.on("close", () => clearInterval(drip));

        return;
      }

      if (req.url === "/slow-redirect") {
        // Each hop answers well within the headers timeout, so only a deadline across hops stops the chain.
        setTimeout(() => {
          res.writeHead(307, { location: "/slow-redirect" });
          res.end();
        }, 150);

        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const basePolicy = {
    allowHttp: true,
    allowPrivateNetwork: true,
    maxRedirects: 3,
    connectTimeoutMs: 2000,
    headersTimeoutMs: 2000,
    requestTimeoutMs: 2000,
    maxResponseBytes: 65536,
  };

  it("performs a basic GET through the pinned dispatcher", async () => {
    const res = await ssrfSafeRequest(`${baseUrl}/ok`, { ...basePolicy, method: "GET" });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body.toString("utf8"))).toEqual({ ok: true });
    expect(res.redirectCount).toBe(0);
  });

  it("falls back to the next validated address when the first refuses, and never dials outside the validated set", async () => {
    // 127.0.0.2 has nothing listening on this port (the server is bound to 127.0.0.1 only): connection refused.
    const twoAddresses: DnsResolver = async () => [
      { address: "127.0.0.2", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ];

    const port = baseUrl.split(":").pop();

    const ok = await ssrfSafeRequest(
      `http://hook.example.test:${port}/ok`,
      { ...basePolicy, method: "GET" },
      twoAddresses,
    );

    expect(ok.statusCode).toBe(200);
    // With only the dead address validated, the request fails rather than wandering to another one.
    const onlyDead: DnsResolver = async () => [{ address: "127.0.0.2", family: 4 }];

    await expect(
      ssrfSafeRequest(`http://hook.example.test:${port}/ok`, { ...basePolicy, method: "GET" }, onlyDead),
    ).rejects.toThrow();
  });

  it("follows a redirect and re-validates the new target", async () => {
    const res = await ssrfSafeRequest(`${baseUrl}/redirect-once`, { ...basePolicy, method: "GET" });

    expect(res.statusCode).toBe(200);
    expect(res.redirectCount).toBe(1);
    expect(res.finalUrl).toContain("/ok");
  });

  it("blocks a redirect chain that exceeds maxRedirects", async () => {
    await expect(
      ssrfSafeRequest(`${baseUrl}/redirect-loop`, { ...basePolicy, method: "GET", maxRedirects: 2 }),
    ).rejects.toThrow(SsrfBlockedError);
  });

  it("rejects when the actual response body exceeds the configured cap", async () => {
    await expect(
      ssrfSafeRequest(`${baseUrl}/big`, { ...basePolicy, method: "GET", maxResponseBytes: 100 }),
    ).rejects.toThrow(ResponseTooLargeError);
  });

  it("truncates (instead of failing) an oversized body when truncateOversizedBody is set, keeping the status code", async () => {
    const res = await ssrfSafeRequest(`${baseUrl}/big`, {
      ...basePolicy,
      method: "GET",
      maxResponseBytes: 100,
      truncateOversizedBody: true,
    });

    expect(res.statusCode).toBe(200);
    expect(res.bodyTruncated).toBe(true);
    expect(res.body.length).toBe(100);
  });

  it("does NOT reach the network at all when the target is blocked by policy (private network disallowed)", async () => {
    await expect(
      ssrfSafeRequest(`${baseUrl}/ok`, { ...basePolicy, allowPrivateNetwork: false, method: "GET" }),
    ).rejects.toThrow(SsrfBlockedError);
  });

  it("times out a request whose headers never arrive within requestTimeoutMs", async () => {
    await expect(
      ssrfSafeRequest(`${baseUrl}/slow-headers`, {
        ...basePolicy,
        method: "GET",
        headersTimeoutMs: 200,
        requestTimeoutMs: 200,
      }),
    ).rejects.toThrow();
  });

  it("ends a response that trickles in forever at the request deadline", async () => {
    const started = Date.now();

    const err = await ssrfSafeRequest(`${baseUrl}/drip`, {
      ...basePolicy,
      method: "GET",
      headersTimeoutMs: 1000,
      requestTimeoutMs: 400,
      maxResponseBytes: 1_000_000,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RequestDeadlineError);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("counts every redirect hop against one deadline", async () => {
    const started = Date.now();

    const err = await ssrfSafeRequest(`${baseUrl}/slow-redirect`, {
      ...basePolicy,
      method: "GET",
      maxRedirects: 20,
      headersTimeoutMs: 1000,
      requestTimeoutMs: 400,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RequestDeadlineError);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("ends DNS validation that never answers at the request deadline", async () => {
    const hanging: DnsResolver = () => new Promise(() => undefined);

    await expect(
      ssrfSafeRequest("http://hook.example.test/ok", { ...basePolicy, method: "GET", requestTimeoutMs: 200 }, hanging),
    ).rejects.toThrow(RequestDeadlineError);
  });
});

describe("ssrfSafeRequest — redirect into a blocked address", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/to-metadata") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/iam/security-credentials/" });
        res.end();

        return;
      }

      if (req.url === "/to-loopback") {
        res.writeHead(307, { location: "http://127.0.0.2:9/admin" });
        res.end();

        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // The initial (test) server is allowlisted as a /32; everything else private stays blocked.
  const policy = {
    method: "POST",
    allowHttp: true,
    allowPrivateNetwork: false,
    privateNetworkAllowlist: ["127.0.0.1/32"],
    maxRedirects: 3,
    connectTimeoutMs: 1000,
    headersTimeoutMs: 1000,
    requestTimeoutMs: 1000,
    maxResponseBytes: 1024,
  };

  it("blocks a safe-looking destination that redirects to cloud metadata, tagged as a redirect-stage block", async () => {
    const err = await ssrfSafeRequest(`${baseUrl}/to-metadata`, policy).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SsrfBlockedError);
    expect((err as SsrfBlockedError).details).toMatchObject({ stage: "redirect", redirectCount: 1 });
  });

  it("blocks a redirect to a loopback address outside the allowlisted /32", async () => {
    await expect(ssrfSafeRequest(`${baseUrl}/to-loopback`, policy)).rejects.toThrow(/Redirect target blocked/);
  });
});
