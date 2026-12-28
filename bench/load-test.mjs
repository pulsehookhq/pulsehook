#!/usr/bin/env node
/**
 * Step load test against a RUNNING PulseHook stack, for sizing a deployment:
 * raises an open-loop arrival rate stage by stage until a stage breaks the
 * service objective, then reports the highest sustainable rate, the first
 * rate that drew a 503, and how long the delivery backlog took to drain.
 *
 *   node bench/load-test.mjs --api=https://api.example --ingress=https://hooks.example \
 *     --target=https://sink.example/hook --start=100 --step=100 --max=3000 [--json] [--out=result.json]
 *
 * Run the generator on a separate host from the gateway, so they do not share
 * CPUs. Each request is a distinct, correctly signed webhook, so every one goes
 * through the full pipeline (rate limit, lookup, HMAC, idempotency, encryption,
 * database transaction + outbox, enqueue) and is delivered to --target.
 *
 * A stage passes when all of these hold:
 *   - p99 latency, measured from the intended send time (no coordinated
 *     omission), is at most --slo-p99-ms;
 *   - the share of responses other than 202 is at most --max-error-ratio;
 *   - the delivery backlog (queued + active + delayed jobs) grew by at most
 *     --max-backlog-ratio of the requests sent, i.e. delivery kept up.
 * A stage whose sends ran late by more than --max-send-lag-ms measured the
 * load generator, not the gateway: the run stops as inconclusive. Add
 * --threads or a second generator host.
 *
 * Limits that would otherwise be measured instead of the gateway:
 *   - ingest is rate-limited per tenant (RATE_LIMIT_INGEST_*). Spread the load
 *     with --tenants, or raise the limit on the stack under test.
 *   - delivery is rate-limited per target; the script sets the target's
 *     rateLimitPerSec to --target-rate (default: --max).
 *   - --target must accept the delivery: an HTTPS endpoint, or an address on
 *     DELIVERY_PRIVATE_NETWORK_ALLOWLIST. Against the compose stack the demo
 *     echo consumer is the default.
 *
 * Options (defaults in brackets):
 *   --api [http://localhost:3000]  --ingress [http://localhost:8080]
 *   --target [http://172.29.0.100:8080/load]   --worker-metrics=URL (optional delivery stats)
 *   --start [100]  --step [100] or --factor=1.5  --max [2000]  --stage-seconds [30]
 *   --bytes [1024]  --tenants [1]  --threads [2]  --timeout-ms [10000]
 *   --slo-p99-ms [250]  --max-error-ratio [0.001]  --max-backlog-ratio [0.05]
 *   --max-send-lag-ms [50]  --drain-timeout-s [300]  --label  --json  --out=FILE
 *
 * The tenants it creates are named load-<label>-<time> and left in place.
 * ADMIN_API_KEY (and METRICS_AUTH_TOKEN when the stack sets one) come from the
 * environment, or from the repository's .env.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

import {
  createSender,
  histogram,
  histogramDelta,
  managementApi,
  payload,
  samples,
  scrapeMetrics,
} from "./gateway-lib.mjs";

const TICK_MS = 2;

if (!isMainThread) generator();
else await main();

/** Worker thread: sends one stage at the given rate and returns raw latencies. */
function generator() {
  const { senders, raw, timeoutMs } = workerData;

  parentPort.on("message", async ({ rate, seconds, offset }) => {
    const total = Math.floor(rate * seconds);
    const intervalNs = 1e9 / rate;
    // Threads interleave their schedules rather than sending in lockstep.
    const start = process.hrtime.bigint() + BigInt(Math.round(intervalNs * offset));
    const latencies = new Float64Array(total);
    const sendLags = new Float64Array(total);
    const statuses = {};
    const inflight = new Set();
    let next = 0;

    const sendOne = async (i, intendedNs) => {
      const sender = senders[i % senders.length];
      let status;

      try {
        const res = await fetch(sender.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-pulsehook-signature": sender.signature,
            "x-pulsehook-event-type": "bench.event",
            "x-pulsehook-event-id": randomUUID(),
          },
          body: raw,
          signal: AbortSignal.timeout(timeoutMs),
        });

        await res.arrayBuffer();
        status = String(res.status);
      } catch (err) {
        status = err?.name === "TimeoutError" ? "timeout" : "error";
      }

      statuses[status] = (statuses[status] ?? 0) + 1;
      latencies[i] = Number(process.hrtime.bigint() - intendedNs) / 1e6;
    };

    while (next < total) {
      const now = process.hrtime.bigint();
      const due = Math.min(total, Math.floor(Number(now - start) / intervalNs) + 1);

      for (; next < due; next++) {
        const intended = start + BigInt(Math.round(intervalNs * next));

        sendLags[next] = Math.max(0, Number(now - intended) / 1e6);
        const p = sendOne(next, intended).finally(() => inflight.delete(p));

        inflight.add(p);
      }

      await new Promise((r) => setTimeout(r, TICK_MS));
    }

    await Promise.all(inflight);
    parentPort.postMessage({ latencies, sendLags, statuses }, [latencies.buffer, sendLags.buffer]);
  });
}

function percentiles(values) {
  const sorted = Float64Array.from(values).sort();
  const at = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0);

  return { p50_ms: at(50), p95_ms: at(95), p99_ms: at(99), p999_ms: at(99.9), max_ms: at(100) };
}

function backlogOf(text) {
  const depth = samples(text, "pulsehook_queue_depth", "state");

  return ["waiting", "prioritized", "active", "delayed"].reduce((n, s) => n + (depth[s] ?? 0), 0);
}

async function main() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, ...v] = a.replace(/^--/, "").split("=");

      return [k, v.length ? v.join("=") : "true"];
    }),
  );
  const num = (k, d) => (args[k] === undefined ? d : Number(args[k]));
  const API = args.api ?? "http://localhost:3000";
  const INGRESS = args.ingress ?? "http://localhost:8080";
  const TARGET = args.target ?? "http://172.29.0.100:8080/load";
  const WORKER_METRICS = args["worker-metrics"];
  const START = num("start", 100);
  const STEP = num("step", 100);
  const FACTOR = args.factor === undefined ? null : Number(args.factor);
  const MAX = num("max", 2000);
  const STAGE_SECONDS = num("stage-seconds", 30);
  const BYTES = num("bytes", 1024);
  const TENANTS = num("tenants", 1);
  const THREADS = num("threads", 2);
  const TIMEOUT_MS = num("timeout-ms", 10_000);
  const SLO_P99 = num("slo-p99-ms", 250);
  const MAX_ERROR = num("max-error-ratio", 0.001);
  const MAX_BACKLOG = num("max-backlog-ratio", 0.05);
  const MAX_SEND_LAG = num("max-send-lag-ms", 50);
  const DRAIN_TIMEOUT_S = num("drain-timeout-s", 300);
  const TARGET_RATE = num("target-rate", MAX);
  const LABEL = args.label ?? "run";
  const JSON_OUT = "json" in args;
  const log = (...m) => {
    if (!JSON_OUT) console.log(...m);
  };

  const api = managementApi(API);
  const status = await api("GET", "/api/v1/status");
  const raw = payload(BYTES);
  const stamp = Date.now();
  const senders = [];

  for (let i = 0; i < TENANTS; i++)
    senders.push(
      await createSender(api, INGRESS, {
        name: `load-${LABEL}-${stamp}-${i}`,
        destinationUrl: TARGET,
        raw,
        rateLimitPerSec: Math.min(10_000, TARGET_RATE),
      }),
    );

  const meta = {
    label: LABEL,
    date: new Date().toISOString(),
    ingress: status.ingress,
    database: status.database?.driver,
    bytes: BYTES,
    stage_seconds: STAGE_SECONDS,
    tenants: TENANTS,
    threads: THREADS,
    generator_cpus: cpus().length,
    slo: { p99_ms: SLO_P99, max_error_ratio: MAX_ERROR, max_backlog_ratio: MAX_BACKLOG },
  };

  log(
    `load test "${LABEL}": ingress=${meta.ingress?.mode}/${meta.ingress?.backend} db=${meta.database} body=${BYTES}B ` +
      `tenants=${TENANTS} threads=${THREADS}; SLO p99<=${SLO_P99}ms errors<=${MAX_ERROR * 100}% backlog<=${MAX_BACKLOG * 100}%`,
  );

  const workers = Array.from(
    { length: THREADS },
    () =>
      new Worker(new URL(import.meta.url), {
        workerData: { senders: senders.map(({ url, signature }) => ({ url, signature })), raw, timeoutMs: TIMEOUT_MS },
      }),
  );
  const runStage = (rate, seconds = STAGE_SECONDS) =>
    Promise.all(
      workers.map(
        (w, i) =>
          new Promise((resolve, reject) => {
            w.once("message", resolve);
            w.once("error", reject);
            w.postMessage({ rate: rate / THREADS, seconds, offset: i / THREADS });
          }),
      ),
    );

  // Warm-up: connection setup, JIT and the source cache stay out of the first stage.
  await runStage(Math.min(START, 50), 5);

  const stages = [];
  let first503 = null;
  let verdict = "max-reached";

  for (let rate = START; rate <= MAX; rate = FACTOR ? Math.round(rate * FACTOR) : rate + STEP) {
    const before = await scrapeMetrics(API);
    const workerBefore = WORKER_METRICS ? await scrapeMetrics(WORKER_METRICS) : null;
    const t0 = process.hrtime.bigint();
    const parts = await runStage(rate);
    const elapsed = Number(process.hrtime.bigint() - t0) / 1e9;
    const after = await scrapeMetrics(API);
    const workerAfter = WORKER_METRICS ? await scrapeMetrics(WORKER_METRICS) : null;

    const statuses = {};

    for (const p of parts) for (const [s, n] of Object.entries(p.statuses)) statuses[s] = (statuses[s] ?? 0) + n;
    const sent = Object.values(statuses).reduce((a, b) => a + b, 0);
    const errors = sent - (statuses["202"] ?? 0);
    const latency = percentiles(parts.flatMap((p) => Array.from(p.latencies)));
    const sendLagP99 = percentiles(parts.flatMap((p) => Array.from(p.sendLags))).p99_ms;
    const backlogGrowth = backlogOf(after) - backlogOf(before);

    const stage = {
      target_rate: rate,
      achieved_rate: sent / elapsed,
      sent,
      statuses,
      error_ratio: sent ? errors / sent : 0,
      ...latency,
      send_lag_p99_ms: sendLagP99,
      backlog_end: backlogOf(after),
      backlog_growth_ratio: sent ? Math.max(0, backlogGrowth) / sent : 0,
      ingest_stages: histogramDelta(
        histogram(before, "pulsehook_ingestion_stage_duration_seconds", "stage"),
        histogram(after, "pulsehook_ingestion_stage_duration_seconds", "stage"),
      ),
    };

    if (workerBefore && workerAfter) {
      const a = samples(workerBefore, "pulsehook_delivery_total", "outcome");
      const b = samples(workerAfter, "pulsehook_delivery_total", "outcome");

      stage.deliveries = Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v - (a[k] ?? 0)]));
      stage.delivery_latency = histogramDelta(
        histogram(workerBefore, "pulsehook_delivery_latency_seconds", "outcome"),
        histogram(workerAfter, "pulsehook_delivery_latency_seconds", "outcome"),
      );
    }

    const failures = [];

    if (stage.p99_ms > SLO_P99) failures.push(`p99 ${stage.p99_ms.toFixed(1)}ms > ${SLO_P99}ms`);

    if (stage.error_ratio > MAX_ERROR)
      failures.push(
        `non-202 ${(stage.error_ratio * 100).toFixed(2)}% ${JSON.stringify(statuses)}` +
          (statuses["429"] ? " (429: raise RATE_LIMIT_INGEST_* or add --tenants)" : ""),
      );

    if (stage.backlog_growth_ratio > MAX_BACKLOG)
      failures.push(`delivery backlog grew by ${(stage.backlog_growth_ratio * 100).toFixed(1)}% of requests`);

    stage.passed = failures.length === 0;
    stage.failures = failures;
    stages.push(stage);

    if (first503 === null && statuses["503"]) first503 = rate;

    log(
      `${String(rate).padStart(6)}/s  achieved ${stage.achieved_rate.toFixed(0).padStart(6)}/s  p50 ${stage.p50_ms.toFixed(1)}  ` +
        `p99 ${stage.p99_ms.toFixed(1)}  max ${stage.max_ms.toFixed(0)} ms  errors ${(stage.error_ratio * 100).toFixed(2)}%  ` +
        `backlog ${stage.backlog_end}  ${stage.passed ? "PASS" : `FAIL: ${failures.join("; ")}`}`,
    );

    if (sendLagP99 > MAX_SEND_LAG) {
      verdict = "generator-bound";
      log(
        `  the generator sent late (p99 ${sendLagP99.toFixed(1)}ms > ${MAX_SEND_LAG}ms): this stage measured the client. ` +
          `Add --threads or a second generator host.`,
      );
      break;
    }

    if (!stage.passed) {
      verdict = "slo-broken";
      break;
    }
  }

  await Promise.all(workers.map((w) => w.terminate()));

  // How long the workers take to deliver what is still queued.
  const drainStart = Date.now();
  let drained = null;

  while (Date.now() - drainStart < DRAIN_TIMEOUT_S * 1000) {
    if (backlogOf(await scrapeMetrics(API)) === 0) {
      drained = (Date.now() - drainStart) / 1000;
      break;
    }

    await new Promise((r) => setTimeout(r, 2000));
  }

  const passing = stages.filter((s) => s.passed);
  const summary = {
    verdict,
    sustainable_rate: passing.length ? passing[passing.length - 1].target_rate : null,
    first_503_rate: first503,
    breaking_stage: verdict === "slo-broken" ? stages[stages.length - 1] : null,
    drain_seconds: drained,
  };

  log(
    `\nsustainable ${summary.sustainable_rate ?? "none"}/s  first 503 at ${first503 ?? "none"}  ` +
      `verdict ${verdict}  backlog drained ${drained === null ? `NOT within ${DRAIN_TIMEOUT_S}s` : `in ${drained.toFixed(0)}s`}`,
  );

  const result = { meta, summary, stages };

  if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2));

  if (JSON_OUT) console.log(JSON.stringify(result, null, 2));
}
