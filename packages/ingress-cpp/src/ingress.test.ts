import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_INGRESS_LIMITS,
  NativeIngressServer,
  findNativeBinding,
  isNativeIngressAvailable,
  probeIoUring,
  type IngressRequest,
  type NativeIngressOptions,
} from "./index";

const available = isNativeIngressAvailable();

// CI sets PULSEHOOK_REQUIRE_NATIVE=1 so a missing addon fails the run instead
// of silently skipping every native test.
if (process.env.PULSEHOOK_REQUIRE_NATIVE === "1" && !available) {
  throw new Error("PULSEHOOK_REQUIRE_NATIVE=1 but the native ingress addon is not built");
}

interface ParsedResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/** Minimal raw HTTP/1.1 client so the tests control every byte on the wire. */
class TcpClient {
  private buffer = Buffer.alloc(0);
  private closed = false;
  private waiters: Array<() => void> = [];
  readonly socket: net.Socket;

  private constructor(socket: net.Socket) {
    this.socket = socket;

    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.notify();
    });

    socket.on("close", () => {
      this.closed = true;
      this.notify();
    });

    socket.on("error", () => {
      this.closed = true;
      this.notify();
    });
  }

  static connect(port: number): Promise<TcpClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port, noDelay: true });

      socket.once("connect", () => resolve(new TcpClient(socket)));
      socket.once("error", reject);
    });
  }

  private notify(): void {
    const w = this.waiters;

    this.waiters = [];

    for (const fn of w) fn();
  }

  private waitForChange(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);

      this.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  send(data: string | Buffer): void {
    this.socket.write(data);
  }

  async readResponse(timeoutMs = 8000, headOnly = false): Promise<ParsedResponse> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      const parsed = this.tryParse(headOnly);

      if (parsed) return parsed;

      if (this.closed) throw new Error(`connection closed before a full response; buffered: ${this.buffer.toString()}`);

      const remaining = deadline - Date.now();

      if (remaining <= 0) throw new Error(`timeout waiting for response; buffered: ${this.buffer.toString()}`);

      await this.waitForChange(remaining);
    }
  }

  private tryParse(headOnly: boolean): ParsedResponse | undefined {
    const headEnd = this.buffer.indexOf("\r\n\r\n");

    if (headEnd === -1) return undefined;

    const head = this.buffer.subarray(0, headEnd).toString("latin1");
    const lines = head.split("\r\n");
    const status = Number.parseInt((lines[0] ?? "").slice(9, 12), 10);
    const headers: Record<string, string> = {};

    for (const line of lines.slice(1)) {
      const idx = line.indexOf(": ");

      if (idx !== -1) headers[line.slice(0, idx)] = line.slice(idx + 2);
    }

    const length = headOnly ? 0 : Number.parseInt(headers["content-length"] ?? "0", 10);
    const total = headEnd + 4 + length;

    if (this.buffer.length < total) return undefined;

    const body = this.buffer.subarray(headEnd + 4, total);

    this.buffer = this.buffer.subarray(total);

    return { status, headers, body: Buffer.from(body) };
  }

  async waitClosed(timeoutMs = 8000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    while (!this.closed) {
      const remaining = deadline - Date.now();

      if (remaining <= 0) return false;

      await this.waitForChange(remaining);
    }

    return true;
  }

  destroy(): void {
    this.socket.destroy();
  }
}

function postJson(tenant: string, source: string, body: string | Buffer, extraHeaders = ""): Buffer {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");

  const head =
    `POST /api/v1/webhooks/ingest/${tenant}${source ? `?source=${source}` : ""} HTTP/1.1\r\n` +
    `Host: ingress.test\r\nContent-Type: application/json\r\nContent-Length: ${payload.length}\r\n${extraHeaders}\r\n`;

  return Buffer.concat([Buffer.from(head, "latin1"), payload]);
}

const HEALTH = "GET /healthz HTTP/1.1\r\nHost: ingress.test\r\n\r\n";

interface Harness {
  server: NativeIngressServer;
  port: number;
  backend: "io_uring" | "epoll";
  requests: IngressRequest[];
  next(timeoutMs?: number): Promise<IngressRequest>;
}

const harnesses: Harness[] = [];

async function startServer(
  options: NativeIngressOptions = {},
  onRequest?: (req: IngressRequest) => void,
): Promise<Harness> {
  const requests: IngressRequest[] = [];
  let wake: (() => void) | undefined;

  const server = new NativeIngressServer({ host: "127.0.0.1", port: 0, ...options }, (req) => {
    requests.push(req);
    wake?.();
    onRequest?.(req);
  });

  const { port, backend } = server.start();

  const harness: Harness = {
    server,
    port,
    backend,
    requests,
    async next(timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;

      while (requests.length === 0) {
        const remaining = deadline - Date.now();

        if (remaining <= 0) throw new Error("no request dispatched within timeout");

        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, remaining);

          wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
      }

      return requests.shift() as IngressRequest;
    },
  };

  harnesses.push(harness);

  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()?.server.close(1000);
});

const backends: Array<"epoll" | "io_uring"> = available && probeIoUring().available ? ["epoll", "io_uring"] : ["epoll"];

describe.skipIf(!available)("native ingress addon", () => {
  it("validates options before touching native code", () => {
    expect(() => new NativeIngressServer({ threads: 0 }, () => {})).toThrow(/threads/);
    expect(() => new NativeIngressServer({ port: -1 }, () => {})).toThrow(/port/);
    expect(() => new NativeIngressServer({ ioBackend: "kqueue" as never }, () => {})).toThrow(/ioBackend/);

    expect(() => new NativeIngressServer({ limits: { maxBodyBytes: 10, bufferBudgetBytes: 5 } }, () => {})).toThrow(
      /bufferBudgetBytes/,
    );

    expect(DEFAULT_INGRESS_LIMITS.maxBodyBytes).toBe(1024 * 1024);
  });

  it("selects the backend: explicit epoll, and auto prefers io_uring when the probe succeeds", async () => {
    const epoll = await startServer({ ioBackend: "epoll" });

    expect(epoll.backend).toBe("epoll");
    expect(epoll.server.stats().backend).toBe("epoll");
    const auto = await startServer({ ioBackend: "auto" });

    expect(auto.backend).toBe(probeIoUring().available ? "io_uring" : "epoll");

    if (!probeIoUring().available) {
      expect(() => new NativeIngressServer({ ioBackend: "io_uring", port: 0 }, () => {}).start()).toThrow(/io_uring/);
    }
  });

  for (const backend of backends) {
    describe(`backend=${backend}`, () => {
      it("serves /healthz over keep-alive and reports stats", async () => {
        const h = await startServer({ ioBackend: backend });
        const c = await TcpClient.connect(h.port);

        c.send(HEALTH + HEALTH);
        const r1 = await c.readResponse();
        const r2 = await c.readResponse();

        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        expect(JSON.parse(r1.body.toString())).toEqual({ status: "ok", backend });
        expect(r1.headers["connection"]).toBe("keep-alive");
        const s = h.server.stats();

        expect(s.requestsTotal).toBe(2);
        expect(s.responses2xx).toBe(2);
        expect(s.connectionsActive).toBe(1);
        expect(s.state).toBe("running");
        c.destroy();
      });

      it("delivers exact bytes, headers and JSON hints, and writes the application's response", async () => {
        const h = await startServer({ ioBackend: backend });
        const c = await TcpClient.connect(h.port);
        const body = JSON.stringify({ id: "evt_ü_1", type: "charge.succeeded", nested: { a: [1, 2, 3] } });

        c.send(postJson("tenant-1", "stripe", body, "Stripe-Signature: t=1,v1=abc\r\nX-Dup: a\r\nX-Dup: b\r\n"));
        const req = await h.next();

        expect(req.method).toBe("POST");
        expect(req.path).toBe("/api/v1/webhooks/ingest/tenant-1");
        expect(req.query).toBe("source=stripe");
        expect(req.tenantId).toBe("tenant-1");
        expect(req.sourceId).toBe("stripe");
        expect(req.mediaType).toBe("application/json");
        expect(req.body.toString("utf8")).toBe(body);
        expect(req.body.length).toBe(Buffer.byteLength(body));
        expect(req.headers["stripe-signature"]).toBe("t=1,v1=abc");
        expect(req.headers["x-dup"]).toBe("a, b");
        expect(req.json).toEqual({ valid: true, id: "evt_ü_1", type: "charge.succeeded" });
        expect(req.remoteAddress).toMatch(/^127\.0\.0\.1:\d+$/);
        expect(typeof req.id).toBe("bigint");
        expect(req.dispatchedAtNs).toBeLessThanOrEqual(process.hrtime.bigint());
        expect(h.server.stats().inflight).toBe(1);

        expect(
          h.server.respond(req.id, {
            status: 202,
            headers: { "content-type": "application/json", "x-request-id": "req_1" },
            body: JSON.stringify({ accepted: true }),
          }),
        ).toBe(true);

        const res = await c.readResponse();

        expect(res.status).toBe(202);
        expect(res.headers["x-request-id"]).toBe("req_1");
        expect(JSON.parse(res.body.toString())).toEqual({ accepted: true });
        // A second answer for the same request is refused and counted, and the caller is told.
        expect(h.server.respond(req.id, { status: 200 })).toBe(false);
        expect(h.server.stats().staleResponses).toBe(1);
        expect(h.server.stats().inflight).toBe(0);
        c.destroy();
      });

      it("keeps headers named like Object.prototype members as plain headers", async () => {
        const h = await startServer({ ioBackend: backend });
        const c = await TcpClient.connect(h.port);
        const body = JSON.stringify({ id: "evt_1" });

        c.send(
          postJson(
            "tenant-1",
            "stripe",
            body,
            "constructor: a\r\n__proto__: b\r\ntoString: c\r\nX-Dup: d\r\nX-Dup: e\r\n",
          ),
        );

        const req = await h.next();

        expect(Object.getPrototypeOf(req.headers)).toBeNull();
        expect(req.headers["constructor"]).toBe("a");
        expect(req.headers["__proto__"]).toBe("b");
        expect(req.headers["tostring"]).toBe("c");
        expect(req.headers["x-dup"]).toBe("d, e");
        expect(Object.keys(req.headers)).toEqual(expect.arrayContaining(["constructor", "__proto__", "tostring"]));

        h.server.respond(req.id, { status: 202, headers: {}, body: "{}" });
        await c.readResponse();
        c.destroy();
      });

      it("forwards binary form-encoded bodies untouched", async () => {
        const h = await startServer({ ioBackend: backend });
        const c = await TcpClient.connect(h.port);
        const body = randomBytes(2048);

        c.send(
          Buffer.concat([
            Buffer.from(
              `POST /api/v1/webhooks/ingest/t1?source=github HTTP/1.1\r\nHost: x\r\n` +
                `Content-Type: application/x-www-form-urlencoded\r\nContent-Length: ${body.length}\r\n\r\n`,
            ),
            body,
          ]),
        );

        const req = await h.next();

        expect(req.body.equals(body)).toBe(true);
        expect(req.json.valid).toBe(false);
        h.server.respond(req.id, { status: 202 });
        expect((await c.readResponse()).status).toBe(202);
        c.destroy();
      });

      it("answers 400/404/405/413/415 in C++ without dispatching", async () => {
        const h = await startServer({ ioBackend: backend, limits: { maxBodyBytes: 1024 } });
        const c = await TcpClient.connect(h.port);

        c.send("GET /nope HTTP/1.1\r\nHost: x\r\n\r\n");
        let r = await c.readResponse();

        expect(r.status).toBe(404);
        expect(JSON.parse(r.body.toString())).toEqual({ error: { code: "NOT_FOUND", message: "route not found" } });

        c.send("GET /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\n\r\n");
        r = await c.readResponse();
        expect(r.status).toBe(405);
        expect(r.headers["allow"]).toBe("POST");

        c.send(
          "POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nhi",
        );

        expect((await c.readResponse()).status).toBe(415);

        c.send(postJson("t1", "", '{"a":'));
        r = await c.readResponse();
        expect(r.status).toBe(400);
        expect(JSON.parse(r.body.toString()).error.code).toBe("MALFORMED_BODY");

        c.send(
          "POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n",
        );

        r = await c.readResponse();
        expect(r.status).toBe(413);
        expect(await c.waitClosed()).toBe(true);

        const smuggle = await TcpClient.connect(h.port);

        smuggle.send(
          "POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n" +
            "Content-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
        );

        r = await smuggle.readResponse();
        expect(r.status).toBe(400);
        expect(JSON.parse(r.body.toString()).error.code).toBe("REQUEST_SMUGGLING");
        expect(await smuggle.waitClosed()).toBe(true);

        expect(h.requests).toHaveLength(0);
        const s = h.server.stats();

        expect(s.requestsDispatched).toBe(0);
        expect(s.routeNotFound).toBe(1);
        expect(s.methodNotAllowed).toBe(1);
        expect(s.unsupportedMediaType).toBe(1);
        expect(s.jsonInvalid).toBe(1);
        expect(s.parseErrorsLimit).toBe(1);
        expect(s.parseErrorsSmuggling).toBe(1);
        expect(s.bufferBytesUsed).toBe(0);
      });

      it("times out slow headers (408) and unanswered requests (503)", async () => {
        const h = await startServer({ ioBackend: backend, limits: { headerTimeoutMs: 200, responseTimeoutMs: 300 } });
        const slow = await TcpClient.connect(h.port);

        slow.send("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\r\nHost: x\r\n");
        const r1 = await slow.readResponse();

        expect(r1.status).toBe(408);
        expect(await slow.waitClosed()).toBe(true);

        const silent = await TcpClient.connect(h.port);

        silent.send(postJson("t1", "", "{}"));
        const req = await h.next();
        const r2 = await silent.readResponse();

        expect(r2.status).toBe(503);
        expect(JSON.parse(r2.body.toString()).error.code).toBe("UPSTREAM_TIMEOUT");
        expect(await silent.waitClosed()).toBe(true);
        // The request timed out: a late answer is refused (false), not silently dropped later.
        expect(h.server.respond(req.id, { status: 202 })).toBe(false);
        const s = h.server.stats();

        expect(s.appTimeouts).toBe(1);
        expect(s.parseErrorsTimeout).toBe(1);
        expect(s.staleResponses).toBe(1);
        expect(s.inflight).toBe(0);
      });

      it("keeps the buffer budget honest in both body modes", async () => {
        for (const bodyMode of ["copy", "external"] as const) {
          const h = await startServer({ ioBackend: backend, bodyMode });
          const c = await TcpClient.connect(h.port);
          const body = `{"blob":"${"x".repeat(100_000)}"}`;

          c.send(postJson("t1", "", body));
          let req: IngressRequest | undefined = await h.next();

          expect(req.body.length).toBe(body.length);

          if (bodyMode === "copy") {
            expect(h.server.stats().bufferBytesUsed).toBe(0);
          } else {
            expect(h.server.stats().bufferBytesUsed).toBe(body.length);
          }

          h.server.respond(req.id, { status: 202 });
          expect((await c.readResponse()).status).toBe(202);
          c.destroy();
          req = undefined;
          h.requests.length = 0;

          if (bodyMode === "external" && typeof global.gc === "function") {
            // The reservation is released by the Buffer finalizer, i.e. by GC.
            for (let i = 0; i < 20 && h.server.stats().bufferBytesUsed !== 0; i++) {
              global.gc();
              await new Promise((r) => setTimeout(r, 20));
            }

            expect(h.server.stats().bufferBytesUsed).toBe(0);
          }

          await h.server.close(500);
          harnesses.pop();
        }
      });

      it("close() waits for in-flight requests, then rejects new connections", async () => {
        const h = await startServer({ ioBackend: backend });
        const idle = await TcpClient.connect(h.port);

        idle.send(HEALTH);
        expect((await idle.readResponse()).status).toBe(200);
        const busy = await TcpClient.connect(h.port);

        busy.send(postJson("t1", "", "{}"));
        const req = await h.next();

        const t0 = Date.now();
        const closing = h.server.close(5000);

        expect(await idle.waitClosed()).toBe(true);
        h.server.respond(req.id, { status: 202 });
        const r = await busy.readResponse();

        expect(r.status).toBe(202);
        expect(r.headers["connection"]).toBe("close");
        await closing;
        expect(Date.now() - t0).toBeLessThan(5000);
        expect(h.server.stats().state).toBe("closed");
        expect(h.server.stats().connectionsActive).toBe(0);
        await expect(TcpClient.connect(h.port)).rejects.toThrow();
        expect(h.server.respond(req.id, { status: 200 })).toBe(false);
        await expect(h.server.close()).resolves.toBeUndefined(); // idempotent
      });

      it("force-closes when the grace period expires", async () => {
        const h = await startServer({ ioBackend: backend });
        const busy = await TcpClient.connect(h.port);

        busy.send(postJson("t1", "", "{}"));
        await h.next();
        const t0 = Date.now();

        await h.server.close(200);
        expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
        expect(await busy.waitClosed()).toBe(true);
      });

      it("uses several ingress threads on one port", async () => {
        const h = await startServer({ ioBackend: backend, threads: 3 });

        expect(h.server.stats().threads).toBe(3);
        const clients = await Promise.all(Array.from({ length: 30 }, () => TcpClient.connect(h.port)));

        clients.forEach((c, i) => c.send(postJson("t1", "s", `{"i":${i}}`)));
        const reqs: IngressRequest[] = [];

        for (let i = 0; i < 30; i++) reqs.push(await h.next());

        const threadsSeen = new Set(reqs.map((r) => r.threadIndex));

        expect(threadsSeen.size).toBeGreaterThan(1);

        for (const r of reqs) expect(h.server.respond(r.id, { status: 202, body: r.body })).toBe(true);

        for (const c of clients) expect((await c.readResponse()).status).toBe(202);

        expect(h.server.stats().inflight).toBe(0);
        clients.forEach((c) => c.destroy());
      });
    });
  }

  it("applies backpressure with 503 when the JS queue is full", async () => {
    // queueLimit=2: while the main thread is blocked (execFileSync below), at
    // most two requests can wait for JavaScript; the rest are refused in C++.
    const h = await startServer({ ioBackend: "auto", queueLimit: 2, limits: { responseTimeoutMs: 10_000 } });

    const script = `
      const net = require("node:net");
      const port = ${h.port};
      const N = 12;
      let done = 0; const codes = [];
      for (let i = 0; i < N; i++) {
        const s = net.connect({ host: "127.0.0.1", port });
        let buf = "";
        s.on("connect", () => s.write("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\\r\\nHost: x\\r\\nContent-Type: application/json\\r\\nContent-Length: 2\\r\\n\\r\\n{}"));
        s.on("data", (d) => { buf += d.toString(); if (buf.includes("\\r\\n\\r\\n")) { codes.push(buf.slice(9, 12)); s.destroy(); finish(); } });
        s.on("error", () => { finish(); });
      }
      function finish() { if (++done === N - 2) { console.log(JSON.stringify(codes)); process.exit(0); } }
      setTimeout(() => { console.log(JSON.stringify(codes)); process.exit(0); }, 4000);
    `;

    const out = execFileSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 10_000 });
    const codes = JSON.parse(out.trim()) as string[];

    expect(codes.length).toBeGreaterThanOrEqual(10);
    expect(codes.every((c) => c === "503")).toBe(true);
    // The two queued requests reach JavaScript once the main thread is free.
    await h.next();
    await h.next();
    const s = h.server.stats();

    expect(s.requestsDispatched).toBe(2);
    expect(s.overloaded).toBeGreaterThanOrEqual(10);
  });

  it("can be started and closed repeatedly without leaking", async () => {
    for (let i = 0; i < 5; i++) {
      const h = await startServer({ ioBackend: "auto" });
      const c = await TcpClient.connect(h.port);

      c.send(postJson("t1", "", `{"round":${i}}`));
      const req = await h.next();

      h.server.respond(req.id, { status: 202 });
      expect((await c.readResponse()).status).toBe(202);
      c.destroy();
      await h.server.close(500);
      harnesses.pop();
      const s = h.server.stats();

      expect(s.state).toBe("closed");
      expect(s.inflight).toBe(0);
      expect(s.failedThreads).toBe(0);
    }
  });
});

describe.skipIf(!available)("native ingress addon teardown", () => {
  // Children load the compiled addon directly (raw N-API surface), so these
  // tests exercise the C++ lifecycle without any TypeScript loader.
  const addonPath = findNativeBinding() as string;

  it("process exit without close() stops the ingress threads cleanly (env cleanup hook)", () => {
    const script = `
      const net = require("node:net");
      const { Server } = require(${JSON.stringify(addonPath)});
      const server = new Server({ host: "127.0.0.1", port: 0 }, (req) => {
        // Answer, then exit abruptly with the connection and threads still alive.
        server.respond(req.id, 202, [], Buffer.alloc(0));
        setTimeout(() => process.exit(0), 50);
      });
      const { port } = server.start();
      const s = net.connect({ host: "127.0.0.1", port }, () =>
        s.write("POST /api/v1/webhooks/ingest/t1 HTTP/1.1\\r\\nHost: x\\r\\nContent-Type: application/json\\r\\nContent-Length: 2\\r\\n\\r\\n{}"));
      s.on("data", (d) => process.stdout.write(d.toString().slice(0, 12)));
    `;

    const out = execFileSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 15_000 });

    expect(out).toContain("HTTP/1.1 202");
  });

  it("terminating a worker thread that owns an ingress server tears it down without crashing", async () => {
    const code = `
      const { parentPort } = require("node:worker_threads");
      const { Server } = require(${JSON.stringify(addonPath)});
      const server = new Server({ host: "127.0.0.1", port: 0 }, () => {});
      const { port } = server.start();
      parentPort.postMessage(port);
    `;

    const worker = new Worker(code, { eval: true });

    const port = await new Promise<number>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });

    // A request is in flight (never answered) when the worker is terminated.
    const c = await TcpClient.connect(port);

    c.send(postJson("t1", "", "{}"));
    await new Promise((r) => setTimeout(r, 100));
    const exitCode = await worker.terminate();

    expect(typeof exitCode).toBe("number");
    expect(await c.waitClosed()).toBe(true);
    // The listener was closed by the cleanup hook, so the port refuses connections.
    await expect(TcpClient.connect(port)).rejects.toThrow();
  });
});
