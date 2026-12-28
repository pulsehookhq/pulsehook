#!/usr/bin/env node
/**
 * End-to-end gateway latency against a RUNNING PulseHook stack (real Redis,
 * real database, real worker). Used for docs/performance.md.
 *
 *   node bench/gateway-bench.mjs \
 *     --api=http://localhost:3000 --ingress=http://localhost:8080 \
 *     --rate=300 --seconds=20 --conns=32 --bytes=1024 --label=native-io_uring [--json]
 *
 * Two generators:
 *   open-loop   a fixed arrival rate (--rate req/s). Latency is measured from
 *               the *intended* send time, so a slow server cannot hide
 *               queueing delay (no coordinated omission).
 *   closed-loop --conns concurrent clients each sending the next request
 *               after the previous response: measures throughput.
 * Each request is a distinct, correctly signed webhook (unique event id) so
 * every one goes through the full pipeline: rate limit, lookup, HMAC,
 * idempotency, encrypt, DB transaction + outbox, BullMQ enqueue.
 * Per-stage statistics come from pulsehook_ingestion_stage_duration_seconds,
 * scraped before and after the measured phases: mean = Δsum/Δcount, and
 * p50/p99 are interpolated inside the Δbuckets (like histogram_quantile), so
 * they cover exactly this run's requests (warm-up excluded).
 *
 *   --warmup=N      sequential warm-up requests (default 50)
 *   --only=open|closed
 */
import { randomUUID } from "node:crypto";
import { createHistogram } from "node:perf_hooks";

import { createSender, histogram, histogramDelta, managementApi, payload, scrapeMetrics } from "./gateway-lib.mjs";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")));
const API = args.api ?? "http://localhost:3000";
const INGRESS = args.ingress ?? "http://localhost:8080";
const RATE = Number(args.rate ?? 300);
const SECONDS = Number(args.seconds ?? 20);
const CONNS = Number(args.conns ?? 32);
const BYTES = Number(args.bytes ?? 1024);
const LABEL = args.label ?? "run";
const JSON_OUT = "json" in args;
const ECHO = args.echo ?? "http://172.29.0.100:8080/bench";
const WARMUP = Number(args.warmup ?? 50);
const ONLY = args.only;

const api = managementApi(API);
const raw = payload(BYTES);
const { url, signature } = await createSender(api, INGRESS, {
  name: `bench-${LABEL}-${Date.now()}`,
  destinationUrl: ECHO,
  raw,
});

async function sendOne() {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-pulsehook-signature": signature,
      "x-pulsehook-event-type": "bench.event",
      "x-pulsehook-event-id": randomUUID(),
    },
    body: raw,
  });

  await res.arrayBuffer();

  return res.status;
}

function pct(h) {
  return {
    samples: h.count,
    p50_ms: h.percentile(50) / 1e6,
    p95_ms: h.percentile(95) / 1e6,
    p99_ms: h.percentile(99) / 1e6,
    p999_ms: h.percentile(99.9) / 1e6,
    max_ms: h.max / 1e6,
  };
}

async function openLoop() {
  const h = createHistogram();
  const statuses = {};
  const intervalNs = BigInt(Math.round(1e9 / RATE));
  const start = process.hrtime.bigint();
  const total = RATE * SECONDS;
  const inflight = new Set();

  for (let i = 0; i < total; i++) {
    const intended = start + intervalNs * BigInt(i);
    const wait = Number(intended - process.hrtime.bigint()) / 1e6;

    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const p = sendOne()
      .then((s) => {
        statuses[s] = (statuses[s] ?? 0) + 1;
        h.record(Math.max(1, Number(process.hrtime.bigint() - intended)));
      })
      .catch(() => {
        statuses.error = (statuses.error ?? 0) + 1;
      })
      .finally(() => inflight.delete(p));

    inflight.add(p);
  }

  await Promise.all(inflight);
  const elapsed = Number(process.hrtime.bigint() - start) / 1e9;

  return { generator: "open-loop", target_rate: RATE, achieved_rate: h.count / elapsed, statuses, ...pct(h) };
}

async function closedLoop() {
  const h = createHistogram();
  const statuses = {};
  const deadline = Date.now() + SECONDS * 1000;
  const start = process.hrtime.bigint();

  await Promise.all(
    Array.from({ length: CONNS }, async () => {
      while (Date.now() < deadline) {
        const t0 = process.hrtime.bigint();

        try {
          const s = await sendOne();

          statuses[s] = (statuses[s] ?? 0) + 1;
        } catch {
          statuses.error = (statuses.error ?? 0) + 1;
        }

        h.record(Math.max(1, Number(process.hrtime.bigint() - t0)));
      }
    }),
  );
  const elapsed = Number(process.hrtime.bigint() - start) / 1e9;

  return { generator: "closed-loop", conns: CONNS, achieved_rate: h.count / elapsed, statuses, ...pct(h) };
}

const STAGE_METRIC = "pulsehook_ingestion_stage_duration_seconds";
const scrapeStages = async () => histogram(await scrapeMetrics(API), STAGE_METRIC, "stage");

const status = await api("GET", "/api/v1/status");
const meta = {
  label: LABEL,
  ingress: status.ingress,
  database: status.database?.driver,
  bytes: BYTES,
  seconds: SECONDS,
  date: new Date().toISOString(),
};

if (!JSON_OUT)
  console.log(
    `gateway bench "${LABEL}": ingress=${meta.ingress?.mode}/${meta.ingress?.backend} db=${meta.database} body=${BYTES}B`,
  );

// Sequential warm-up so connection setup, JIT and caches are not in the measurement.
for (let i = 0; i < WARMUP; i++) await sendOne();
const before = await scrapeStages();
const open = ONLY === "closed" ? null : await openLoop();
const closed = ONLY === "open" ? null : await closedLoop();
const stages = histogramDelta(before, await scrapeStages());
const result = { meta, open, closed, stages };

if (JSON_OUT) console.log(JSON.stringify(result, null, 2));
else {
  for (const r of [open, closed].filter(Boolean)) {
    console.log(
      `${r.generator.padEnd(11)} rate ${r.achieved_rate.toFixed(0)}/s  n=${r.samples}  p50 ${r.p50_ms.toFixed(2)} ms  p95 ${r.p95_ms.toFixed(2)}  ` +
        `p99 ${r.p99_ms.toFixed(2)}  p99.9 ${r.p999_ms.toFixed(2)}  max ${r.max_ms.toFixed(1)}  statuses ${JSON.stringify(r.statuses)}`,
    );
  }

  for (const [stage, s] of Object.entries(stages)) {
    console.log(
      `stage ${stage.padEnd(12)} n=${s.count}  mean ${s.mean_ms.toFixed(2)} ms  p50≈${s.p50_ms_est.toFixed(2)} ms  p99≈${s.p99_ms_est.toFixed(2)} ms`,
    );
  }
}
