#!/usr/bin/env node
/**
 * N-API and ingress microbenchmarks for docs/performance.md.
 *
 *   node bench/napi-bench.mjs [--json] [--seconds=5] [--conns=32] [--only=crypto|ingress]
 *
 * Sections:
 *   crypto   Rust verifyHmacSha256 / hashSha256 (napi-rs, async, Tokio pool)
 *            vs node:crypto (sync, main thread) — per-call latency incl. the
 *            async hop, sequential calls, perf_hooks histograms (ns).
 *   ingress  The native ingress with a trivial JS responder (respond 202
 *            immediately) on loopback, closed-loop keep-alive clients:
 *            io_uring vs epoll, external vs copy body mode, 1/16/256 KiB
 *            bodies. Baseline: a plain Node http server doing the same
 *            (raw body collected, 202) — i.e. what INGRESS_MODE=node costs
 *            before any business logic.
 *
 * Every number is a measurement from this process on this machine; nothing
 * is extrapolated. Latencies are client-observed per request (closed loop:
 * each connection sends the next request after reading the response).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { createHistogram } from "node:perf_hooks";
import { createRequire } from "node:module";
import os from "node:os";

// Resolve the workspace packages through the API, which depends on both.
const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")));
const JSON_OUT = "json" in args;
const SECONDS = Number(args.seconds ?? 5);
const CONNS = Number(args.conns ?? 32);
const results = [];

function pct(h) {
  return {
    samples: h.count,
    p50_us: h.percentile(50) / 1000,
    p95_us: h.percentile(95) / 1000,
    p99_us: h.percentile(99) / 1000,
    p999_us: h.percentile(99.9) / 1000,
    max_us: h.max / 1000,
    mean_us: h.mean / 1000,
  };
}

function record(section, name, bytes, h, extra = {}) {
  const r = { section, name, bytes, ...pct(h), ...extra };

  results.push(r);

  if (!JSON_OUT) {
    console.log(
      `${section.padEnd(8)} ${name.padEnd(52)} ${String(bytes).padStart(7)} B  n=${String(r.samples).padEnd(7)} ` +
        `p50 ${r.p50_us.toFixed(1).padStart(8)} µs  p95 ${r.p95_us.toFixed(1).padStart(8)}  p99 ${r.p99_us.toFixed(1).padStart(8)}  ` +
        `p99.9 ${r.p999_us.toFixed(1).padStart(8)}` +
        (extra.req_per_s
          ? `  ${extra.req_per_s.toFixed(0)} req/s  ${extra.mib_per_s.toFixed(1)} MiB/s  err ${extra.errors} reconn ${extra.reconnects}` +
            (extra.overloaded ? ` 503s ${extra.overloaded}` : "")
          : ""),
    );
  }
}

const SIZES = [
  ["1KiB", 1024],
  ["16KiB", 16 * 1024],
  ["256KiB", 256 * 1024],
];

function jsonBody(bytes) {
  let s = '{"id":"evt_1","type":"charge.succeeded","items":[';
  let first = true;

  while (s.length + 64 < bytes) {
    s += (first ? "" : ",") + '{"sku":"SKU-0001","qty":3,"price":12.5,"tags":["a","b"]}';
    first = false;
  }

  return Buffer.from(s + "]}", "utf8");
}

// ---------------------------------------------------------------------------
async function benchCrypto() {
  const crypto = require("@pulsehook/crypto-rust");
  const secret = randomBytes(32);

  for (const [label, bytes] of SIZES) {
    const payload = jsonBody(bytes);
    const sig = createHmac("sha256", secret).update(payload).digest();
    const iterations = bytes >= 256 * 1024 ? 2000 : bytes >= 16 * 1024 ? 10000 : 30000;

    let h = createHistogram();

    for (let i = 0; i < iterations; i++) {
      const t0 = process.hrtime.bigint();
      const ok = await crypto.verifyHmacSha256(secret, payload, sig);

      h.record(Number(process.hrtime.bigint() - t0));

      if (!ok) throw new Error("verify failed");
    }

    record("crypto", `rust verifyHmacSha256 (async, tokio) ${label}`, bytes, h);

    h = createHistogram();

    for (let i = 0; i < iterations; i++) {
      const t0 = process.hrtime.bigint();
      const mac = createHmac("sha256", secret).update(payload).digest();
      const ok = timingSafeEqual(mac, sig);

      h.record(Number(process.hrtime.bigint() - t0));

      if (!ok) throw new Error("verify failed");
    }

    record("crypto", `node:crypto createHmac + timingSafeEqual ${label}`, bytes, h);

    h = createHistogram();

    for (let i = 0; i < iterations; i++) {
      const t0 = process.hrtime.bigint();

      await crypto.hashSha256(payload);
      h.record(Number(process.hrtime.bigint() - t0));
    }

    record("crypto", `rust hashSha256 (async, tokio) ${label}`, bytes, h);

    h = createHistogram();

    for (let i = 0; i < iterations; i++) {
      const t0 = process.hrtime.bigint();

      createHash("sha256").update(payload).digest();
      h.record(Number(process.hrtime.bigint() - t0));
    }

    record("crypto", `node:crypto createHash sha256 ${label}`, bytes, h);
  }
}

// ---------------------------------------------------------------------------
// Closed-loop raw HTTP/1.1 keep-alive client: `conns` connections, each
// sending request N+1 after reading response N. Latency = client-observed.
// When the server closes a connection (it does after
// INGRESS_MAX_REQUESTS_PER_CONNECTION requests, or on `connection: close`)
// the client reconnects, as real HTTP clients do; reconnects are counted.
function runLoad({ port, request, seconds, conns }) {
  return new Promise((resolve) => {
    const h = createHistogram();
    let errors = 0;
    let reconnects = 0;
    let bytesSent = 0;
    const deadline = Date.now() + seconds * 1000;
    let open = conns;

    const finishOne = () => {
      if (--open === 0) resolve({ h, errors, bytesSent, reconnects });
    };

    const startConnection = (first) => {
      if (!first) reconnects++;
      const socket = net.connect({ host: "127.0.0.1", port, noDelay: true });
      let buf = Buffer.alloc(0);
      let t0 = 0n;
      let awaiting = false;
      let done = false;

      const stop = () => {
        if (done) return;
        done = true;
        socket.destroy();
        finishOne();
      };

      const sendNext = () => {
        if (Date.now() >= deadline) return stop();
        t0 = process.hrtime.bigint();
        awaiting = true;
        socket.write(request);
        bytesSent += request.length;
      };

      socket.on("connect", sendNext);
      socket.on("data", (d) => {
        buf = buf.length ? Buffer.concat([buf, d]) : d;

        for (;;) {
          const headEnd = buf.indexOf("\r\n\r\n");

          if (headEnd === -1) return;
          const head = buf.subarray(0, headEnd).toString("latin1");
          const m = /\r\ncontent-length: (\d+)/i.exec(head);
          const total = headEnd + 4 + (m ? Number(m[1]) : 0);

          if (buf.length < total) return;
          const status = Number(buf.subarray(9, 12).toString());

          if (status !== 202) errors++;
          h.record(Number(process.hrtime.bigint() - t0));
          awaiting = false;
          buf = buf.subarray(total);

          if (/\r\nconnection: close/i.test(head)) return; // wait for close, then reconnect
          sendNext();

          if (buf.length === 0) return;
        }
      });

      const onGone = () => {
        if (done) return;

        if (awaiting) errors++; // closed with a request outstanding
        done = true;
        open--; // replaced by the reconnect below (or finished)

        if (Date.now() >= deadline) {
          open++;
          finishOne();

          return;
        }

        open++;
        startConnection(false);
      };

      socket.on("close", onGone);
      socket.on("error", () => {});
    };

    for (let c = 0; c < conns; c++) startConnection(true);
  });
}

function makeRequest(body) {
  return Buffer.concat([
    Buffer.from(
      `POST /api/v1/webhooks/ingest/t1?source=s1 HTTP/1.1\r\nHost: bench\r\nContent-Type: application/json\r\n` +
        `X-PulseHook-Signature: sha256=${"0".repeat(64)}\r\nContent-Length: ${body.length}\r\n\r\n`,
    ),
    body,
  ]);
}

async function benchIngress() {
  const { NativeIngressServer, probeIoUring } = require("@pulsehook/ingress-cpp");
  const backends = probeIoUring().available ? ["io_uring", "epoll"] : ["epoll"];
  const ACCEPTED = { status: 202, headers: { "content-type": "application/json" }, body: '{"accepted":true}' };

  const configs = [];

  for (const backend of backends)
    for (const bodyMode of ["external", "copy"]) configs.push({ backend, bodyMode, threads: 1 });
  // Scaling check: the ingress thread does full JSON validation, so large
  // bodies are CPU-bound on it; INGRESS_THREADS spreads that across cores.
  configs.push({ backend: backends[0], bodyMode: "copy", threads: 4 });

  for (const { backend, bodyMode, threads } of configs) {
    {
      let server;

      server = new NativeIngressServer(
        { host: "127.0.0.1", port: 0, threads, ioBackend: backend, bodyMode, limits: { maxBodyBytes: 1 << 20 } },
        (req) => server.respond(req.id, ACCEPTED),
      );
      const { port } = server.start();

      for (const [label, bytes] of SIZES) {
        const request = makeRequest(jsonBody(bytes));

        // Warm-up, then measure.
        await runLoad({ port, request, seconds: 1, conns: CONNS });
        const { h, errors, bytesSent, reconnects } = await runLoad({ port, request, seconds: SECONDS, conns: CONNS });
        const st = server.stats();

        record(
          "ingress",
          `native ${backend} ${bodyMode} body, ${threads} thread${threads > 1 ? "s" : ""}, 202 responder ${label}`,
          bytes,
          h,
          {
            req_per_s: h.count / SECONDS,
            mib_per_s: bytesSent / SECONDS / (1024 * 1024),
            errors,
            reconnects,
            conns: CONNS,
            overloaded: st.overloaded,
            buffer_bytes_after: st.bufferBytesUsed,
          },
        );
      }

      await server.close(1000);
    }
  }

  for (const validate of [false, true]) {
    // Baselines: Node's http server collecting the raw body and answering 202;
    // with validate=true it also JSON.parse()s the body, i.e. the same work the
    // native ingress does with simdjson before handing a request to JS.
    const nodeServer = http.createServer((req, res) => {
      const chunks = [];

      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);

        if (validate) JSON.parse(raw.toString("utf8"));
        // Explicit content-length (as the native ingress sends) — otherwise Node
        // answers with chunked encoding and the comparison is not like for like.
        const out = '{"accepted":true}';

        res.writeHead(202, { "content-type": "application/json", "content-length": Buffer.byteLength(out) });
        res.end(out);
      });
    });

    nodeServer.keepAliveTimeout = 60_000;
    await new Promise((r) => nodeServer.listen(0, "127.0.0.1", r));
    const nodePort = nodeServer.address().port;

    for (const [label, bytes] of SIZES) {
      const request = makeRequest(jsonBody(bytes));

      await runLoad({ port: nodePort, request, seconds: 1, conns: CONNS });
      const { h, errors, bytesSent, reconnects } = await runLoad({
        port: nodePort,
        request,
        seconds: SECONDS,
        conns: CONNS,
      });

      record("ingress", `node:http baseline${validate ? " + JSON.parse" : ""}, raw body, 202 ${label}`, bytes, h, {
        req_per_s: h.count / SECONDS,
        mib_per_s: bytesSent / SECONDS / (1024 * 1024),
        errors,
        reconnects,
        conns: CONNS,
      });
    }

    nodeServer.closeAllConnections();
    await new Promise((r) => nodeServer.close(r));
  }
}

const meta = {
  node: process.version,
  platform: `${os.platform()} ${os.release()}`,
  cpu: os.cpus()[0]?.model,
  cores: os.cpus().length,
  seconds: SECONDS,
  conns: CONNS,
  date: new Date().toISOString(),
};

if (!JSON_OUT)
  console.log(`PulseHook N-API benchmarks — ${meta.cpu} (${meta.cores} cores), node ${meta.node}, ${meta.platform}\n`);
const only = args.only;

if (!only || only === "crypto") await benchCrypto();

if (!only || only === "ingress") await benchIngress();

if (JSON_OUT) console.log(JSON.stringify({ meta, results }, null, 2));
