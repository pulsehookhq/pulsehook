#!/usr/bin/env node
/**
 * Outbound delivery client: a fresh connection per request (the behaviour before ADR-024) versus the
 * keep-alive OutboundConnectionPool, over plain HTTP and over TLS, sequentially and with concurrency.
 *
 *   pnpm build && node bench/outbound-keepalive.mjs [--requests 300] [--concurrency 8] [--out bench/results-outbound-keepalive.json]
 *
 * Everything is loopback and single machine, so absolute numbers are small and the CPU is shared with the
 * server: read the ratios, not the milliseconds. TLS uses a throwaway self-signed certificate generated with
 * openssl and trusted through NODE_EXTRA_CA_CERTS (the script re-executes itself to set that before start-up).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);

  return i >= 0 ? args[i + 1] : fallback;
};

const REQUESTS = Number(opt("requests", 300));
const CONCURRENCY = Number(opt("concurrency", 8));
const OUT = opt("out", path.join(here, "results-outbound-keepalive.json"));

if (!process.env.PULSEHOOK_BENCH_CERT_DIR) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ph-bench-tls-"));

  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      path.join(dir, "key.pem"),
      "-out",
      path.join(dir, "cert.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], {
    stdio: "inherit",
    env: { ...process.env, PULSEHOOK_BENCH_CERT_DIR: dir, NODE_EXTRA_CA_CERTS: path.join(dir, "cert.pem") },
  });

  process.exit(res.status ?? 1);
}

const { ssrfSafeRequest, OutboundConnectionPool } = await import(
  pathToFileURL(path.join(here, "../packages/security/dist/index.js")).href
);
const dir = process.env.PULSEHOOK_BENCH_CERT_DIR;
const tlsOptions = { key: readFileSync(path.join(dir, "key.pem")), cert: readFileSync(path.join(dir, "cert.pem")) };

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

const handler = (_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end('{"ok":true}');
};

const resolver = async () => [{ address: "127.0.0.1", family: 4 }];

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function run(label, scheme, pooled, concurrency) {
  const server = scheme === "https" ? https.createServer(tlsOptions, handler) : http.createServer(handler);
  let connections = 0;

  server.on(scheme === "https" ? "secureConnection" : "connection", () => (connections += 1));
  const port = await listen(server);
  const pool = pooled
    ? new OutboundConnectionPool({ connectionsPerPool: Math.max(1, Math.min(4, concurrency)) })
    : undefined;
  const url = `${scheme}://localhost:${port}/hook`;
  const send = () =>
    ssrfSafeRequest(
      url,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"event":"bench"}',
        allowHttp: true,
        allowPrivateNetwork: true,
        maxRedirects: 0,
        connectTimeoutMs: 5000,
        headersTimeoutMs: 5000,
        requestTimeoutMs: 5000,
        maxResponseBytes: 65536,
        ...(pool ? { pool } : {}),
      },
      resolver,
    );

  for (let i = 0; i < 20; i++) await send(); // warm-up (JIT, DNS-free, first TLS session)
  connections = 0;

  const latencies = [];
  const started = process.hrtime.bigint();
  let issued = 0;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (issued < REQUESTS) {
        issued += 1;
        const t0 = process.hrtime.bigint();
        const res = await send();

        if (res.statusCode !== 200) throw new Error(`unexpected status ${res.statusCode}`);
        latencies.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
    }),
  );
  const totalMs = Number(process.hrtime.bigint() - started) / 1e6;

  latencies.sort((a, b) => a - b);
  await pool?.close();
  await new Promise((resolve) => server.close(resolve));

  return {
    label,
    scheme,
    pooled,
    concurrency,
    requests: latencies.length,
    connectionsOpened: connections,
    totalMs: Math.round(totalMs),
    requestsPerSec: Math.round((latencies.length / totalMs) * 1000),
    meanMs: +(latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(3),
    p50Ms: +percentile(latencies, 50).toFixed(3),
    p95Ms: +percentile(latencies, 95).toFixed(3),
  };
}

const results = [];

for (const scheme of ["http", "https"]) {
  for (const concurrency of [1, CONCURRENCY]) {
    for (const pooled of [false, true]) {
      const r = await run(`${scheme} c=${concurrency} ${pooled ? "pooled" : "fresh"}`, scheme, pooled, concurrency);

      results.push(r);
      console.log(
        `${r.label.padEnd(20)} ${String(r.requestsPerSec).padStart(6)} req/s  mean ${r.meanMs
          .toFixed(2)
          .padStart(
            7,
          )} ms  p50 ${r.p50Ms.toFixed(2).padStart(7)}  p95 ${r.p95Ms.toFixed(2).padStart(7)}  connections ${r.connectionsOpened}`,
      );
    }
  }
}

writeFileSync(
  OUT,
  JSON.stringify(
    { node: process.version, cpus: os.cpus()[0]?.model, requests: REQUESTS, concurrency: CONCURRENCY, results },
    null,
    2,
  ) + "\n",
);
console.log(`\nwrote ${path.relative(process.cwd(), OUT)}`);
