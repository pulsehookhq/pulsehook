import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ssrfSafeRequest } from "./outbound-client";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/**
 * What a redirect carries. Two real loopback servers stand in for two origins (a different port is a different
 * origin); `/echo` answers with the method, headers and body it actually received, so every assertion is about
 * what arrived on the wire. `allowPrivateNetwork` is used only because the servers are on 127.0.0.1.
 */
describe("ssrfSafeRequest — what a redirect carries", () => {
  let origin: http.Server;
  let other: http.Server;
  let originUrl: string;
  let otherUrl: string;

  const echo: Handler = (req, res) => {
    const chunks: Buffer[] = [];

    req.on("data", (c: Buffer) => chunks.push(c));

    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });

      res.end(
        JSON.stringify({ method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
  };

  const redirect =
    (status: number, location: () => string): Handler =>
    (req, res) => {
      req.resume();
      res.writeHead(status, { location: location() });
      res.end();
    };

  const routes =
    (self: () => string, elsewhere: () => string): Handler =>
    (req, res) => {
      const handlers: Record<string, Handler> = {
        "/echo": echo,
        "/same-307": redirect(307, () => `${self()}/echo`),
        "/same-302": redirect(302, () => `${self()}/echo`),
        "/other-307": redirect(307, () => `${elsewhere()}/echo`),
        "/other-308": redirect(308, () => `${elsewhere()}/echo`),
        "/other-303": redirect(303, () => `${elsewhere()}/echo`),
        "/bounce": redirect(307, () => `${elsewhere()}/back`),
        "/back": redirect(307, () => `${elsewhere()}/echo`),
      };

      (handlers[req.url ?? ""] ?? ((_req, s) => s.writeHead(404).end()))(req, res);
    };

  const listen = async (server: http.Server): Promise<string> => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  beforeEach(async () => {
    origin = http.createServer(
      routes(
        () => originUrl,
        () => otherUrl,
      ),
    );

    other = http.createServer(
      routes(
        () => otherUrl,
        () => originUrl,
      ),
    );

    originUrl = await listen(origin);
    otherUrl = await listen(other);
  });

  afterEach(async () => {
    await Promise.all([origin, other].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  const BODY = '{"id":"evt_1"}';

  // A delivery as the worker sends it: PulseHook's own headers plus a tenant's credentials.
  const delivery = {
    method: "POST",
    allowHttp: true,
    allowPrivateNetwork: true,
    maxRedirects: 5,
    connectTimeoutMs: 2000,
    headersTimeoutMs: 2000,
    requestTimeoutMs: 2000,
    maxResponseBytes: 65536,
    body: BODY,
    headers: {
      authorization: "Bearer tenant-secret",
      "x-api-key": "tenant-key",
      "X-Custom-Token": "tenant-token",
      "content-type": "application/json",
      "user-agent": "PulseHook/1.0 (+webhook-delivery)",
      "idempotency-key": "evt_1",
      "x-pulsehook-event-id": "evt_1",
    },
  };

  const received = async (path: string) => {
    const res = await ssrfSafeRequest(`${originUrl}${path}`, delivery);

    return JSON.parse(res.body.toString("utf8")) as { method: string; headers: Record<string, string>; body: string };
  };

  it("withholds the target's credentials from another origin, and keeps PulseHook's own headers", async () => {
    const seen = await received("/other-307");

    expect(seen.method).toBe("POST");
    expect(seen.body).toBe(BODY);
    expect(seen.headers["content-type"]).toBe("application/json");
    expect(seen.headers["idempotency-key"]).toBe("evt_1");
    expect(seen.headers["x-pulsehook-event-id"]).toBe("evt_1");
    expect(seen.headers["user-agent"]).toBe("PulseHook/1.0 (+webhook-delivery)");

    for (const credential of ["authorization", "x-api-key", "x-custom-token"]) {
      expect(seen.headers[credential]).toBeUndefined();
    }
  });

  it("does the same for a 308", async () => {
    const seen = await received("/other-308");

    expect(seen.method).toBe("POST");
    expect(seen.headers["authorization"]).toBeUndefined();
    expect(seen.headers["x-api-key"]).toBeUndefined();
  });

  it("keeps every header on a redirect within the same origin", async () => {
    const seen = await received("/same-307");

    expect(seen.method).toBe("POST");
    expect(seen.body).toBe(BODY);
    expect(seen.headers["authorization"]).toBe("Bearer tenant-secret");
    expect(seen.headers["x-api-key"]).toBe("tenant-key");
    expect(seen.headers["x-custom-token"]).toBe("tenant-token");
  });

  it("does not get the credentials back when a chain returns to the original origin", async () => {
    const seen = await received("/bounce");

    expect(seen.method).toBe("POST");
    expect(seen.headers["authorization"]).toBeUndefined();
    expect(seen.headers["x-api-key"]).toBeUndefined();
    expect(seen.headers["x-pulsehook-event-id"]).toBe("evt_1");
  });

  it("turns a 303 into a GET with no body or content headers, and still withholds credentials from another origin", async () => {
    const seen = await received("/other-303");

    expect(seen.method).toBe("GET");
    expect(seen.body).toBe("");
    expect(seen.headers["content-type"]).toBeUndefined();
    expect(seen.headers["content-length"]).toBeUndefined();
    expect(seen.headers["authorization"]).toBeUndefined();
    expect(seen.headers["x-pulsehook-event-id"]).toBe("evt_1");
  });

  it("turns a 302 after POST into a GET, keeping the credentials within the same origin", async () => {
    const seen = await received("/same-302");

    expect(seen.method).toBe("GET");
    expect(seen.body).toBe("");
    expect(seen.headers["content-type"]).toBeUndefined();
    expect(seen.headers["authorization"]).toBe("Bearer tenant-secret");
  });
});
