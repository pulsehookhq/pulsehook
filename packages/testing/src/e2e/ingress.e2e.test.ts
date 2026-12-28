import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitFor } from "../index";
import { startStack, type Stack } from "./harness";

/**
 * The native (C++) ingress in the full stack: real containers, the compiled
 * API with INGRESS_MODE=native, the worker, and raw TCP where the attack
 * needs bytes that fetch() would never send (request smuggling, bodies that
 * never arrive). Everything the Express path used to answer is now answered
 * either by the addon (framing/limits/routing/JSON) or by the unchanged
 * ingestion pipeline behind it — with one error format for both.
 */

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  closed: boolean;
}

function rawRequest(port: number, bytes: string, timeoutMs = 8000): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let buf = "";
    let done = false;

    const finish = (closed: boolean) => {
      if (done) return;

      done = true;
      clearTimeout(timer);
      socket.destroy();
      const headEnd = buf.indexOf("\r\n\r\n");

      if (headEnd === -1) return reject(new Error(`no response; got ${JSON.stringify(buf)}`));

      const lines = buf.slice(0, headEnd).split("\r\n");
      const headers: Record<string, string> = {};

      for (const line of lines.slice(1)) {
        const idx = line.indexOf(": ");

        if (idx !== -1) headers[line.slice(0, idx).toLowerCase()] = line.slice(idx + 2);
      }

      const length = Number.parseInt(headers["content-length"] ?? "0", 10);

      resolve({
        status: Number.parseInt((lines[0] ?? "").slice(9, 12), 10),
        headers,
        body: buf.slice(headEnd + 4, headEnd + 4 + length),
        closed,
      });
    };

    const timer = setTimeout(() => finish(false), timeoutMs);

    socket.on("connect", () => socket.write(bytes));

    socket.on("data", (d) => {
      buf += d.toString("latin1");
      const headEnd = buf.indexOf("\r\n\r\n");

      if (headEnd === -1) return;

      const m = /\r\ncontent-length: (\d+)/i.exec(buf.slice(0, headEnd));
      const length = m ? Number.parseInt(m[1] as string, 10) : 0;

      if (buf.length >= headEnd + 4 + length) {
        // Give the server a moment to close if it intends to (close-after-send).
        setTimeout(() => finish(socket.destroyed || !socket.writable), 150);
        socket.once("close", () => finish(true));
        socket.once("end", () => finish(true));
      }
    });

    socket.on("close", () => finish(true));
    socket.on("error", reject);
  });
}

describe("native ingress end-to-end (C++ addon + NestJS + Postgres + Redis)", () => {
  let stack: Stack;
  let port: number;

  beforeAll(async () => {
    stack = await startStack("postgresql");
    expect(stack.ingressPort).not.toBeNull();
    port = stack.ingressPort as number;
    stack.downstream.script("/ok", [{ status: 200, body: "ok" }]);
  }, 240_000);

  afterAll(async () => {
    await stack?.stop();
  });

  it("reports the native ingress and its I/O backend in /api/v1/status", async () => {
    const res = await stack.http("GET", "/api/v1/status");

    expect(res.status).toBe(200);
    expect(res.body.ingress).toMatchObject({ mode: "native", port, state: "running" });
    expect(["io_uring", "epoll"]).toContain(res.body.ingress.backend);
    expect(res.body.ingress.backend).toBe(stack.ingressBackend);
  });

  it("no longer mounts the ingest route on the management port", async () => {
    const res = await fetch(`${stack.baseUrl}/api/v1/webhooks/ingest/t1?source=s1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });

    expect(res.status).toBe(404);
  });

  it("does not expose management routes on the ingress port", async () => {
    const res = await rawRequest(port, "GET /api/v1/tenants HTTP/1.1\r\nHost: x\r\n\r\n");

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: { code: "NOT_FOUND", message: "route not found" } });
    const health = await rawRequest(port, "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n");

    expect(health.status).toBe(200);
  });

  it("accepts a signed webhook through the C++ ingress, persists it and delivers it", async () => {
    const sc = await stack.scenario("ingress-ok", stack.downstream.url("/ok"));
    const res = await sc.send({ order: 1, note: "through the native ingress" });

    expect(res.status).toBe(202);
    expect(res.body.status).toBe("accepted");
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    const event = await stack.http("GET", `/api/v1/events/${res.body.eventId}`);

    expect(event.status).toBe(200);
    expect(event.body.tenantId).toBe(sc.tenant.id);

    await waitFor(
      async () => {
        const attempts = await stack.attemptsOf(res.body.eventId as string);

        return attempts.some((a) => a.outcome === "success" && a.httpStatus === 200);
      },
      { timeoutMs: 20_000, description: "delivery through the native ingress" },
    );
  });

  it("rejects a bad signature with 401 in the same error format as the Express path", async () => {
    const sc = await stack.scenario("ingress-badsig", stack.downstream.url("/ok"));
    const res = await sc.send({ n: 1 }, { badSignature: true });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBeTruthy();
    expect(res.body.error.requestId).toBeTruthy();
  });

  it("answers duplicates with 200 through the ingress", async () => {
    const sc = await stack.scenario("ingress-dup", stack.downstream.url("/ok"));
    const first = await sc.send({ n: 2 }, { eventId: "evt-dup-ingress" });
    const second = await sc.send({ n: 2 }, { eventId: "evt-dup-ingress" });

    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(second.body.status).toBe("duplicate");
    expect(second.body.eventId).toBe(first.body.eventId);
  });

  it("rejects unsupported content types with 415 before the application sees them", async () => {
    const sc = await stack.scenario("ingress-415", stack.downstream.url("/ok"));

    const res = await stack.http("POST", `/api/v1/webhooks/ingest/${sc.tenant.id}?source=${sc.source.id}`, {
      key: null,
      raw: Buffer.from("hello"),
      headers: { "content-type": "text/plain", "x-pulsehook-signature": "sha256=" + "0".repeat(64) },
    });

    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
  });

  it("rejects malformed JSON with 400 MALFORMED_BODY before signature verification", async () => {
    const sc = await stack.scenario("ingress-json", stack.downstream.url("/ok"));

    const res = await stack.http("POST", `/api/v1/webhooks/ingest/${sc.tenant.id}?source=${sc.source.id}`, {
      key: null,
      raw: Buffer.from('{"unterminated": '),
      headers: { "content-type": "application/json", "x-pulsehook-signature": "sha256=" + "0".repeat(64) },
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("MALFORMED_BODY");
  });

  it("rejects an oversized Content-Length with 413 before reading any body byte", async () => {
    // MAX_PAYLOAD_BYTES is 65536 in E2E_ENV. No body is sent at all.
    const res = await rawRequest(
      port,
      "POST /api/v1/webhooks/ingest/t?source=s HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n" +
        "Content-Length: 70000\r\n\r\n",
    );

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body).error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(res.headers["connection"]).toBe("close");
    expect(res.closed).toBe(true);
  });

  it("rejects request smuggling (Transfer-Encoding + Content-Length) with 400 and closes", async () => {
    const res = await rawRequest(
      port,
      "POST /api/v1/webhooks/ingest/t?source=s HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n" +
        "Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /admin HTTP/1.1\r\n\r\n",
    );

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.code).toBe("REQUEST_SMUGGLING");
    expect(res.closed).toBe(true);
  });

  it("rejects a bare-LF / malformed request line with 400 and closes", async () => {
    const res = await rawRequest(port, "POST /api/v1/webhooks/ingest/t HTTP/1.1\nHost: x\n\n");

    expect(res.status).toBe(400);
    expect(res.closed).toBe(true);
  });

  it("exposes ingress metrics under the brief's names", async () => {
    const text = await (await fetch(`${stack.baseUrl}/metrics`)).text();

    expect(text).toMatch(
      new RegExp(`pulsehook_ingress_backend_info\\{[^}]*backend="${stack.ingressBackend}"[^}]*\\} 1`),
    );

    expect(text).toMatch(/pulsehook_ingress_requests_total\{[^}]*result="ok"[^}]*\} [1-9]/);
    expect(text).toMatch(/pulsehook_ingress_requests_total\{[^}]*result="client_error"[^}]*\} [1-9]/);
    expect(text).toMatch(/pulsehook_ingress_parse_errors_total\{[^}]*kind="smuggling"[^}]*\} [1-9]/);
    expect(text).toMatch(/pulsehook_ingress_parse_errors_total\{[^}]*kind="limit"[^}]*\} [1-9]/);
    expect(text).toMatch(/pulsehook_ingress_parse_errors_total\{[^}]*kind="content_type"[^}]*\} [1-9]/);
    expect(text).toMatch(/pulsehook_ingress_parse_errors_total\{[^}]*kind="json"[^}]*\} [1-9]/);
    // prom-client adds the default `service` label to every series.
    expect(text).toMatch(/pulsehook_ingress_inflight(\{[^}]*\})? 0\n/);
    expect(text).toMatch(/pulsehook_ingress_buffer_bytes(\{[^}]*\})? \d+\n/);
    expect(text).toMatch(/pulsehook_ingestion_stage_duration_seconds_count\{[^}]*stage="verify"[^}]*\} [1-9]/);
    expect(text).toMatch(/pulsehook_ingestion_stage_duration_seconds_count\{[^}]*stage="persist"[^}]*\} [1-9]/);

    expect(text).toMatch(
      /pulsehook_http_requests_total\{[^}]*route="\/api\/v1\/webhooks\/ingest\/:tenantId"[^}]*status_code="202"[^}]*\} [1-9]/,
    );
  });

  it("never logs webhook bodies or signatures on the native path", () => {
    const text = stack.logs.text();

    expect(text).not.toContain("through the native ingress");

    for (const secret of stack.signingSecrets) expect(text).not.toContain(secret);
  });
});
