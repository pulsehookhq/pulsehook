# PulseHook Performance

This document records **what was measured, how, and on what**. The "ultra-low-latency" description in the original specification is treated as a hypothesis to test, not a result. Every number below comes from a run on the machine described next. Nothing is extrapolated, and no claim is made beyond the conditions stated.

Three kinds of numbers are kept strictly apart:

| Kind                           | What it isolates                                                                                                | Tool                                               |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **Native microbenchmark**      | One C++ layer: llhttp framing, routing, simdjson. No Node, no sockets.                                          | `packages/ingress-cpp/bench/parse_bench.cpp`       |
| **N-API / ingress benchmark**  | The Rust crypto calls including the async hop; the native ingress over loopback TCP with a trivial JS responder | `bench/napi-bench.mjs`                             |
| **End-to-end gateway latency** | A signed webhook through the whole running stack: ingress → HMAC → Redis → database → BullMQ → 202              | `bench/gateway-bench.mjs` against `docker compose` |

## Environment

| Item      | Value                                                                                                                                                                                                                                  |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU       | Intel Core i5-8250U, 4 cores / 8 threads, 6 MiB L3, AVX2, **no SHA-NI**. It is a laptop part and was **capped at 1.6 GHz** during all runs (`powersave` governor, `scaling_max_freq` = 1.6 GHz), so absolute numbers are conservative. |
| Memory    | 16 GB                                                                                                                                                                                                                                  |
| OS        | Linux 7.0.0-30-generic (Ubuntu), io_uring enabled (`io_uring_disabled = 0`)                                                                                                                                                            |
| Compilers | g++ 15.2.0 (`-O2 -DNDEBUG`, CMake `Release`), rustc 1.98.1 (release profile, `lto = true`)                                                                                                                                             |
| Runtime   | Node.js 20.11.0                                                                                                                                                                                                                        |
| Libraries | llhttp 9.4.3, simdjson 3.13.0 (runtime kernel `haswell`, AVX2), liburing 2.14, napi-rs 2 (`tokio_rt`), RustCrypto `hmac` 0.12 / `sha2` 0.10                                                                                            |

Percentiles come from full sample sets (native) or `perf_hooks.createHistogram` (Node), always with the sample count. "p99.9" on fewer than about 10 000 samples rests on a handful of observations and is marked as such.

---

## 1. Native microbenchmarks (C++ only)

```bash
cd packages/ingress-cpp && cmake --preset bench && cmake --build --preset bench && ./build/bench/ingress_bench [--json]
```

- Each operation is timed individually with `steady_clock`, single-threaded.
- The request is a realistic Stripe-style webhook: 8 headers including a long `Stripe-Signature`, and a JSON body of the stated size (objects, strings with escapes, floats).
- "Full request" means parsing the request line, all headers and the body into a `ParsedRequest`, including the one body `memcpy` into the padded, budget-accounted body buffer.
- "Segments" feeds the same bytes in 1460-byte pieces, a typical TCP MSS.

Recorded in `bench/results-native.jsonl` (one JSON object per line).

| Operation                                       | Size    | Samples   | p50     | p95     | p99     | p99.9     |
| ----------------------------------------------- | ------- | --------- | ------- | ------- | ------- | --------- |
| Route match (`/api/v1/webhooks/ingest/:tenant`) | 58 B    | 1 000 000 | 178 ns  | 335 ns  | 411 ns  | 598 ns    |
| llhttp: full request, one feed                  | 1.5 KiB | 200 000   | 4.2 µs  | 4.5 µs  | 8.9 µs  | 16.8 µs   |
| llhttp: full request, 1460 B segments           | 1.5 KiB | 200 000   | 4.4 µs  | 4.6 µs  | 8.6 µs  | 13.0 µs   |
| simdjson: validate + `id`/`type` hints          | 1 KiB   | 200 000   | 2.4 µs  | 3.8 µs  | 4.9 µs  | 11.2 µs   |
| llhttp: full request, one feed                  | 16 KiB  | 30 000    | 4.9 µs  | 5.1 µs  | 10.2 µs | 19.2 µs   |
| llhttp: full request, 1460 B segments           | 16 KiB  | 30 000    | 5.5 µs  | 5.7 µs  | 11.8 µs | 19.4 µs   |
| simdjson: validate + `id`/`type` hints          | 16 KiB  | 30 000    | 38.5 µs | 57.9 µs | 69.1 µs | 85.6 µs   |
| llhttp: full request, one feed                  | 256 KiB | 2 000     | 28.7 µs | 38.9 µs | 50.5 µs | 65.9 µs ¹ |
| llhttp: full request, 1460 B segments           | 256 KiB | 2 000     | 32.8 µs | 51.6 µs | 59.5 µs | 74.3 µs ¹ |
| simdjson: validate + `id`/`type` hints          | 256 KiB | 2 000     | 632 µs  | 924 µs  | 1.06 ms | 1.37 ms ¹ |

¹ Two observations above p99.9; indicative only.

**Reading it:**

- **HTTP framing is not the bottleneck.** About 4 µs of fixed cost per request (header strings, validation) plus a `memcpy` of the body: 3 GiB/s at 16 KiB, 8.7 GiB/s at 256 KiB. Segmenting into MSS-sized feeds costs under 10%.
- **Full JSON validation is the expensive native stage.** It runs at about **400 MiB/s** on this 1.6 GHz-capped CPU with the AVX2 kernel. simdjson's multi-GB/s figures come from faster clocks and simpler documents; this body is dense with small objects and floats. A 256 KiB webhook costs about 0.63 ms of ingress-thread CPU.
- **A fix these numbers produced.** The body buffer used to be value-initialised (`make_unique<char[]>`), i.e. zero-filled before being overwritten. Allocating it uninitialised and zeroing only the 64-byte simdjson padding took the 256 KiB full-request parse from 49 µs to 29 µs at p50.

## 2. N-API microbenchmarks: Rust crypto vs `node:crypto`

```bash
node bench/napi-bench.mjs --only=crypto [--json]
```

- Sequential calls. Latency is measured from JS, so the Rust figures **include the async hop**: napi-rs `tokio_rt` schedules the work on a Tokio worker and resolves a Promise back on the JS thread.
- `node:crypto` runs synchronously on the JS thread via OpenSSL.

Recorded in `bench/results-napi.json`.

| Operation                                      | Size    | Samples | p50     | p95     | p99     | p99.9     |
| ---------------------------------------------- | ------- | ------- | ------- | ------- | ------- | --------- |
| Rust `verifyHmacSha256` (async)                | 1 KiB   | 30 000  | 68.2 µs | 113 µs  | 271 µs  | 1.86 ms   |
| `node:crypto` `createHmac` + `timingSafeEqual` | 1 KiB   | 30 000  | 21.2 µs | 28.7 µs | 44.0 µs | 292 µs    |
| Rust `hashSha256` (async)                      | 1 KiB   | 30 000  | 75.6 µs | 138 µs  | 358 µs  | 3.19 ms   |
| `node:crypto` `createHash('sha256')`           | 1 KiB   | 30 000  | 9.9 µs  | 21.8 µs | 31.7 µs | 56.3 µs   |
| Rust `verifyHmacSha256` (async)                | 16 KiB  | 10 000  | 262 µs  | 427 µs  | 760 µs  | 2.48 ms   |
| `node:crypto` `createHmac` + `timingSafeEqual` | 16 KiB  | 10 000  | 88.6 µs | 146 µs  | 167 µs  | 187 µs    |
| Rust `hashSha256` (async)                      | 16 KiB  | 10 000  | 258 µs  | 399 µs  | 546 µs  | 2.12 ms   |
| `node:crypto` `createHash('sha256')`           | 16 KiB  | 10 000  | 84.7 µs | 137 µs  | 157 µs  | 173 µs    |
| Rust `verifyHmacSha256` (async)                | 256 KiB | 2 000   | 2.80 ms | 3.74 ms | 5.07 ms | 9.78 ms ¹ |
| `node:crypto` `createHmac` + `timingSafeEqual` | 256 KiB | 2 000   | 1.30 ms | 2.29 ms | 2.48 ms | 4.16 ms ¹ |
| Rust `hashSha256` (async)                      | 256 KiB | 2 000   | 2.83 ms | 4.14 ms | 4.69 ms | 4.98 ms ¹ |
| `node:crypto` `createHash('sha256')`           | 256 KiB | 2 000   | 1.30 ms | 2.08 ms | 2.32 ms | 2.53 ms ¹ |

**Reading it.** On this machine the Rust path is **slower per call** than OpenSSL, and the difference has two parts:

- **A fixed cost of about 50 µs per call** for the Tokio hop and Promise resolution. It dominates small payloads.
- **A per-byte cost about 2.2× higher.** RustCrypto's `sha2` uses a portable implementation here: this CPU has no SHA-NI, and the crate has no AVX2 path. OpenSSL uses hand-tuned AVX2 assembly.

**Why the Rust boundary stays anyway** (ADR-006):

- `node:crypto` runs on the JS thread and blocks it: 1.3 ms per 256 KiB is 1.3 ms in which no other request, timer or I/O callback runs. The Rust path never blocks the event loop.
- Verification is constant-time by construction (`Mac::verify_slice`), and its API cannot throw on malformed input.

**Knobs if the cost matters:**

- enable the `sha2` crate's `asm` feature;
- run on CPUs with SHA-NI, where `sha2` uses the hardware instructions;
- verify small payloads synchronously.

None of these is done now. The measured cost is small against the end-to-end budget below.

## 3. Native ingress over loopback (N-API boundary included)

```bash
node bench/napi-bench.mjs --only=ingress --seconds=5 --conns=32 [--json]
```

**Setup:**

- The native ingress listens on 127.0.0.1. Its JS handler calls `respond(id, 202, …)` immediately, so there is **no business logic**: this measures ingress + Node-API handoff + response path only.
- **Closed loop:** 32 keep-alive connections, each sending the next request when the previous response arrives.
- Each configuration gets 1 s of warm-up, then 5 s measured.
- Connections are re-opened when the server closes them after `INGRESS_MAX_REQUESTS_PER_CONNECTION` (100), which shows up as "reconnects".

**Baselines.** Node's own `http` server on the same loop:

- one that collects the raw body and answers 202;
- one that also `JSON.parse`s it, which is the same validation the native path does before handing a request to JS.

Both set `content-length` so responses are framed identically.

**Important caveats:**

- **The load generator runs in the same Node process** (same event loop) as the JS responder, as it does for the baselines. Absolute throughput is therefore lower than with an external load generator, and the comparison is between configurations, not an absolute capacity figure.
- **In a closed loop, latency is mostly queueing.** By Little's law, 32 in flight at about 11 000 req/s gives about 2.9 ms. The p50 values below reflect that, not the service time.

| Configuration                                | Body    | Samples | req/s  | p50      | p95      | p99      | p99.9      | Errors | Reconnects |
| -------------------------------------------- | ------- | ------- | ------ | -------- | -------- | -------- | ---------- | ------ | ---------- |
| native **io_uring**, external body, 1 thread | 1 KiB   | 56 015  | 11 203 | 2.52 ms  | 4.14 ms  | 5.19 ms  | 7.92 ms    | 0      | 544        |
| native io_uring, copy body, 1 thread         | 1 KiB   | 58 161  | 11 632 | 2.45 ms  | 4.10 ms  | 4.98 ms  | 5.68 ms    | 0      | 576        |
| native **epoll**, external body, 1 thread    | 1 KiB   | 56 367  | 11 273 | 2.52 ms  | 4.30 ms  | 6.67 ms  | 11.67 ms   | 0      | 544        |
| native epoll, copy body, 1 thread            | 1 KiB   | 60 099  | 12 020 | 2.39 ms  | 4.91 ms  | 5.06 ms  | 6.83 ms    | 0      | 580        |
| native io_uring, copy body, **4 threads**    | 1 KiB   | 41 859  | 8 372  | 3.75 ms  | 5.35 ms  | 6.64 ms  | 9.37 ms    | 0      | 397        |
| `node:http`, raw body                        | 1 KiB   | 37 542  | 7 508  | 3.96 ms  | 5.70 ms  | 7.32 ms  | 9.27 ms    | 0      | 0          |
| `node:http` + `JSON.parse`                   | 1 KiB   | 29 230  | 5 846  | 5.10 ms  | 7.59 ms  | 8.84 ms  | 10.69 ms   | 0      | 0          |
| native io_uring, external body, 1 thread     | 16 KiB  | 54 866  | 10 973 | 2.58 ms  | 4.31 ms  | 6.02 ms  | 9.42 ms    | 0      | 544        |
| native io_uring, copy body, 1 thread         | 16 KiB  | 53 519  | 10 704 | 2.67 ms  | 4.30 ms  | 5.61 ms  | 16.02 ms   | 0      | 512        |
| native epoll, external body, 1 thread        | 16 KiB  | 41 678  | 8 336  | 3.22 ms  | 6.64 ms  | 9.78 ms  | 14.46 ms   | 0      | 403        |
| native epoll, copy body, 1 thread            | 16 KiB  | 51 183  | 10 237 | 3.08 ms  | 3.87 ms  | 4.99 ms  | 6.25 ms    | 0      | 493        |
| native io_uring, copy body, 4 threads        | 16 KiB  | 42 214  | 8 443  | 3.87 ms  | 4.92 ms  | 5.56 ms  | 7.05 ms    | 0      | 416        |
| `node:http`, raw body                        | 16 KiB  | 33 999  | 6 800  | 4.55 ms  | 5.64 ms  | 6.48 ms  | 8.77 ms    | 0      | 0          |
| `node:http` + `JSON.parse`                   | 16 KiB  | 9 544   | 1 909  | 16.14 ms | 19.42 ms | 24.95 ms | 84.02 ms   | 0      | 0          |
| native io_uring, external body, 1 thread     | 256 KiB | 4 672   | 934    | 33.2 ms  | 42.3 ms  | 47.4 ms  | 53.9 ms ¹  | 0      | 32         |
| native io_uring, copy body, 1 thread         | 256 KiB | 4 792   | 958    | 32.9 ms  | 38.0 ms  | 41.9 ms  | 44.5 ms ¹  | 0      | 32         |
| native epoll, external body, 1 thread        | 256 KiB | 4 115   | 823    | 37.7 ms  | 47.6 ms  | 51.4 ms  | 53.9 ms ¹  | 0      | 32         |
| native epoll, copy body, 1 thread            | 256 KiB | 3 901   | 780    | 39.9 ms  | 51.6 ms  | 59.0 ms  | 65.3 ms ¹  | 0      | 32         |
| native io_uring, copy body, **4 threads**    | 256 KiB | 10 720  | 2 144  | 13.4 ms  | 26.8 ms  | 45.1 ms  | 82.6 ms    | 0      | 88         |
| `node:http`, raw body                        | 256 KiB | 10 462  | 2 092  | 14.3 ms  | 21.9 ms  | 25.1 ms  | 65.9 ms    | 0      | 0          |
| `node:http` + `JSON.parse`                   | 256 KiB | 740     | 148    | 202 ms   | 311 ms   | 1 048 ms | 1 596 ms ¹ | 0      | 0          |

**What this shows:**

- **Like-for-like, the native ingress is faster at every size.** Doing the same work (framing plus full JSON validation), it is 1.9× (1 KiB), 5.6× (16 KiB) and 6.3× (256 KiB, 1 thread) the throughput of `node:http` + `JSON.parse`. With 4 threads at 256 KiB it is 14×.
  - The reason: `JSON.parse` runs on the single JS thread. simdjson runs on the ingress thread(s), in parallel with JavaScript.
- **Against a Node server that validates nothing**, the native ingress is still 1.5× (1 KiB) and 1.6× (16 KiB) faster. It is **slower at 256 KiB on one thread** (≈ 950 vs 2 092 req/s), because simdjson's ~0.63 ms per body saturates that thread (§1). Four ingress threads (`INGRESS_THREADS=4`) bring it level (2 144 req/s).
- **More threads do not help small bodies here.** With a trivial responder, the Node main thread (which also runs the load generator) is the bottleneck, and extra ingress threads only add wake-ups. The default is `INGRESS_THREADS=1`. Raise it for large-body, JSON-heavy traffic.
- **io_uring vs epoll.** No consistent difference at 1 KiB. io_uring was 5–20% ahead at 256 KiB and ahead or level at 16 KiB, but run-to-run variation on this machine is of the same order. For this workload, where large keep-alive requests are answered after a cross-thread hop, io_uring is **not** a decisive win. That is why falling back to epoll under Docker's default seccomp profile costs little (ADR-003).
- **External vs copy body mode.** No consistent throughput or latency difference; the per-request Buffer object dominates, not the `memcpy`. But native memory held in the buffer budget at the end of each run was:

  | Body mode | 1 KiB  | 16 KiB  | 256 KiB |
  | --------- | ------ | ------- | ------- |
  | external  | 0.7 MB | 10.1 MB | 26.7 MB |
  | copy      | 0      | 0       | 0       |

  External Buffers are freed only when V8 collects them, and V8 does not account their size, so the budget fills while memory merely waits for GC. With no speed benefit to offset that, **`copy` is the default** (ADR-005).

- **Nothing failed.** 0 errors and 0 overload rejections (503) in every configuration.

## 4. End-to-end gateway latency

```bash
node bench/gateway-bench.mjs --rate=20 --seconds=30 --conns=16 --bytes=1024 --label=<name> [--ingress=http://localhost:3000] --json
```

**Setup.**

- **Stack.** The full `docker compose` stack on the same laptop: api, worker, dashboard, PostgreSQL, MongoDB (idle), Redis, Elasticsearch and the echo consumer. PostgreSQL mode, default configuration.
- **One change for the benchmark.** The per-tenant ingest and per-target delivery rate limits were lifted (`RATE_LIMIT_*=1000000`), because the defaults (50/s per tenant) would otherwise answer 429.
- **Requests.** Every request is a distinct, correctly signed webhook: generic HMAC provider, unique event id, 1 KiB JSON body. Each one runs the whole pipeline: native ingress → rate limit → tenant/source/secret lookup → Rust HMAC → Redis idempotency → AES-GCM + SHA-256 → DB transaction (event + outbox) → BullMQ enqueue → outbox/event status updates → `202`.
- **Delivery.** It happens asynchronously in the worker and is not part of the measured latency, but it competes for the same CPU and database.
- **Load generator.** Node `fetch` (keep-alive) on the host, after 50 sequential warm-up requests.
  - _Open loop:_ 20 req/s for 30 s (600 samples). Latency is measured from each request's **intended** send time, so queueing is not hidden (no coordinated omission).
  - _Closed loop:_ 16 concurrent clients for 30 s, which measures saturation throughput.
- **Stage statistics** are the `pulsehook_ingestion_stage_duration_seconds` deltas over the measured window.

Results are in `bench/results-gateway-*.json`. Runs were sequential, in the order listed, against the same growing database.

| Ingress (run order)                                 | Open loop p50 | p95     | p99     | p99.9   | Closed loop req/s | Closed p50 | p95    | p99    | p99.9  |
| --------------------------------------------------- | ------------- | ------- | ------- | ------- | ----------------- | ---------- | ------ | ------ | ------ |
| 1. native, **io_uring**                             | 28.6 ms       | 48.8 ms | 59.6 ms | 74.7 ms | 68.7              | 221 ms     | 361 ms | 441 ms | 527 ms |
| 2. native, **epoll** (Docker default seccomp)       | 32.1 ms       | 76.0 ms | 93.4 ms | 100 ms  | 62.3              | 239 ms     | 400 ms | 447 ms | 519 ms |
| 3. **`INGRESS_MODE=node`** (Express path)           | 35.0 ms       | 87.3 ms | 118 ms  | 153 ms  | 61.9              | 246 ms     | 376 ms | 427 ms | 458 ms |
| 4. native, io_uring (**control**, repeat of 1)      | 33.7 ms       | 73.7 ms | 121 ms  | 174 ms  | 70.8              | 217 ms     | 330 ms | 373 ms | 414 ms |
| 5. native, io_uring, **Elasticsearch shipping off** | 29.1 ms ¹     | 45.2 ms | 59.5 ms | 73.4 ms | 81.2              | 179 ms     | 319 ms | 445 ms | 627 ms |

¹ The first open-loop run right after restarting api and worker without Elasticsearch had a transient multi-second stall: p95 3.2 s, during which Postgres recorded a requested checkpoint. An identical rerun a minute later is the row shown. Both are in `bench/results-gateway-native-io_uring-no-es*.json`.

**Where the time goes.** Unloaded: open loop at 20 req/s, run 5 (n = 600). Quantiles are estimated from histogram buckets.

| Stage                                                         | Mean    | p50 (est.) | p99 (est.)   |
| ------------------------------------------------------------- | ------- | ---------- | ------------ |
| `lookup`: tenant, source, encrypted secret (3 Prisma queries) | 5.6 ms  | 5.7 ms     | 19 ms        |
| `verify`: decrypt secret + Rust HMAC                          | 0.39 ms | 0.38 ms    | 2.2 ms       |
| `idempotency`: Redis `SET NX EX`                              | 0.58 ms | 0.58 ms    | 2.2 ms       |
| `encrypt`: AES-256-GCM + Rust SHA-256                         | 0.35 ms | 0.35 ms    | 2.2 ms       |
| `persist`: one transaction, event + outbox rows               | 9.6 ms  | 8.5 ms     | 24 ms        |
| `enqueue`: BullMQ add + mark outbox row published             | 4.4 ms  | 4.0 ms     | 10 ms        |
| native ingress: C++ → JS hand-off (from request logs)         | —       | 0.27 ms    | 3.1 ms (p95) |

The named stages add up to about 21 ms of the ~29 ms p50. The rest is the rate-limit and idempotency-annotation Redis calls, the event-status update (another commit), the realtime publish, and the HTTP client. **About 20 ms, roughly 70% of a webhook's latency, is database round trips through Prisma.** Each PostgreSQL commit alone costs about 3 ms here (fsync; measured with `psql \timing`). Everything this project moved to native code (framing, JSON validation, HMAC, hashing) adds up to **about 1 ms**.

**What the saturation runs show.**

- **The ceiling is the host, not the ingress.** During the closed-loop runs (sampled with `docker stats`) the api used ~1.6 cores, the worker ~1.2–1.5, Elasticsearch ~1.4–2.3 (indexing every log line), and PostgreSQL ~0.5–0.65. That is on 8 hardware threads capped at 1.6 GHz, which also run the load generator. Throughput therefore tops out at 62–81 req/s, and closed-loop latency is queueing: 16 in flight / ~70 req/s ≈ 230 ms.
- **The ingress implementation does not change end-to-end results on this stack.** io_uring, epoll and the Node/Express path differ by less than two identical io_uring runs differ from each other (runs 1 and 4). The loopback benchmark (§3) shows the native ingress is faster _as an HTTP front end_. But with ~30 ms of storage work behind every request, a few hundred microseconds saved in front of it are invisible end to end.
- **Log shipping is a real cost.** Turning off in-process Elasticsearch shipping raised saturation throughput by about 15% (70.8 → 81.2 req/s). Shipping logs from stdout with a node-level collector moves that cost off the request path.

**What would move end-to-end latency** (not done; listed so nobody reaches for more native code first):

1. ~~Cache tenant/source/secret lookups for a few seconds: −5.6 ms.~~ **Done 2026-09-24** for the source and its secret (ADR-025); the tenant now comes from the cached policy. Measured in section 7: `lookup` 10.4 ms → 0.28 ms under saturation; about +9% closed-loop throughput end to end.
2. ~~Fold the outbox "published" and event "queued" updates into fewer commits.~~ **Done 2026-09-24** (one conditional transaction, ADR-025).
3. Run PostgreSQL on storage with cheaper fsync.
4. Give services their own CPUs.

## 5. Native memory footprint (fixed cost, not load-dependent)

Two costs don't scale with traffic and are easy to under-provision for: each ingress thread's simdjson parse tape is preallocated to `MAX_PAYLOAD_BYTES` at startup and never resized, so total footprint is `INGRESS_THREADS × MAX_PAYLOAD_BYTES` regardless of load; and `INGRESS_BODY_MODE=external` ties buffer-budget release to V8 GC timing, so idle-GC periods under bursty traffic can produce `503 overloaded` before the byte budget is actually exhausted (why `copy` is the default, ADR-005). Sizing guidance: `docs/operations.md` "Native memory sizing".

## 6. Outbound delivery: fresh connection versus keep-alive pool

`bench/outbound-keepalive.mjs` (results in `bench/results-outbound-keepalive.json`) sends 300 POSTs through `ssrfSafeRequest` to a loopback server, over HTTP and over TLS, serially and with 8 in flight, with and without the `OutboundConnectionPool` (ADR-024). It is loopback on one machine with the client and server sharing the CPU: read the ratios, not the milliseconds.

| Scenario          | Fresh connection                       | Pooled                                 | Speed-up |
| ----------------- | -------------------------------------- | -------------------------------------- | -------- |
| HTTP, serial      | 1,099 req/s, mean 0.91 ms, p95 1.14 ms | 3,134 req/s, mean 0.32 ms, p95 0.37 ms | 2.9×     |
| HTTP, 8 in flight | 1,294 req/s, mean 6.15 ms, p95 8.18 ms | 4,019 req/s, mean 1.97 ms, p95 2.58 ms | 3.1×     |
| TLS, serial       | 287 req/s, mean 3.49 ms, p95 4.47 ms   | 3,095 req/s, mean 0.32 ms, p95 0.40 ms | 10.8×    |
| TLS, 8 in flight  | 300 req/s, mean 26.5 ms, p95 29.4 ms   | 4,084 req/s, mean 1.94 ms, p95 3.98 ms | 13.6×    |

The TLS handshake per delivery capped a worker process at roughly 300 deliveries per second. With the pool, 300 requests used 2 connections (8 in flight) instead of 300.

## 7. Ingest hot path after the source cache and keep-alive pool (Node 22, real images)

The same `bench/gateway-bench.mjs` run as section 4 (`--rate=20 --seconds=30 --conns=16 --bytes=1024`, native io_uring, Elasticsearch shipping off, rate limits lifted), against a **second compose project built from the branch** (Node 22 images, PostgreSQL mode), on the same laptop. The only difference between the two runs is two settings, so it is a controlled comparison of those two features; the single-commit settlement (ADR-025) and Node 22 are in **both** arms and cannot be isolated here.

| Arm                                                  | Open-loop p50 / p95 / p99 | Closed-loop req/s | Closed-loop p50 / p95 |
| ---------------------------------------------------- | ------------------------- | ----------------- | --------------------- |
| `SOURCE_CACHE_TTL_MS=0`, `DELIVERY_KEEP_ALIVE=false` | 15.1 / 17.6 / 19.0 ms     | 159.3             | 96.9 / 132.6 ms       |
| defaults (cache on, keep-alive on)                   | 13.6 / 16.0 / 19.3 ms     | 173.6             | 89.0 / 122.7 ms       |

Stage means over each whole run (about 5,800 requests, mostly the saturated closed loop): `lookup` **10.4 ms → 0.28 ms**; `persist` 34.8 → 37.0 ms and `enqueue` 15.2 → 16.0 ms (unchanged within noise: they are database-bound under saturation). Results: `bench/results-gateway-node22-cache-and-keepalive-off.json` and `...-on.json`.

Reading it honestly:

- The cache removes the lookup cost almost entirely, but under saturation the database work in `persist` and `enqueue` dominates, so the end-to-end gain is about **9% throughput** and **1.5 ms on the unloaded p50**. Run-to-run variation on this laptop was of that order in section 4 (runs 1 and 4 differ by 3% in throughput and 5 ms in p50), so the unloaded p50 difference is within noise; the `lookup` stage and the throughput gain are the solid results.
- These absolute numbers are **not comparable with section 4**: they were taken on a different day, on Node 22, with different background load (section 4's p50 was 28.6 ms; this run's unchanged-settings arm is 15.1 ms), so do not read the gap as the effect of one change.
- The keep-alive pool (ADR-024) acts in the worker, off the request path, so it shows up here only through CPU contention; its own measurement is section 6.

## 8. Capacity on the target host: step load test

`bench/load-test.mjs` answers the sizing question in the deployment guide: how much traffic one deployment sustains, and where it starts answering `503`. It raises an open-loop arrival rate stage by stage (`--start`, `--step` or `--factor`, `--max`, `--stage-seconds`) and stops at the first stage that breaks the service objective:

- p99 latency, measured from the intended send time, above `--slo-p99-ms` (default 250);
- more than `--max-error-ratio` of responses other than `202` (default 0.1%);
- the delivery backlog (`pulsehook_queue_depth` waiting + prioritized + active + delayed) growing by more than `--max-backlog-ratio` of the requests sent (default 5%), i.e. the workers fell behind.

It reports the highest passing rate, the first rate that drew a `503`, the per-stage ingest breakdown (as in section 4), and how long the backlog took to drain afterwards. A stage whose own sends ran late (`--max-send-lag-ms`) measured the client, not the gateway, and ends the run as `generator-bound`; add `--threads` or run the generator on a second host. With `--worker-metrics=URL` it also records delivery outcomes and latency per stage.

What it needs from the stack under test:

- **Ingest limits.** Ingest is rate-limited per tenant (`RATE_LIMIT_INGEST_*`, 50/s by default). Spread the load over `--tenants`, or raise the limit for the test; a stage that fails on `429` says so.
- **Delivery limits.** Delivery is rate-limited per target; the script sets its targets' `rateLimitPerSec` to `--target-rate` (default `--max`).
- **A target that accepts the deliveries:** an HTTPS sink, or an address on `DELIVERY_PRIVATE_NETWORK_ALLOWLIST`. Against the compose stack the demo echo consumer is the default.
- `ADMIN_API_KEY`, and `METRICS_AUTH_TOKEN` when the stack sets one (required in production). The tenants it creates (`load-<label>-<time>`) stay in the database, so run it against a staging copy, not a production database.

**Smoke run (2026-10-07), not a capacity figure.** On the development laptop (1.6 GHz cap, generator and whole stack on one machine, native io_uring, PostgreSQL), stages of 8 s at 50, 100 and 150/s: 50/s p99 50 ms and 100/s p99 97 ms passed; 150/s broke the objective (p99 696 ms, backlog growth 6%), with `persist` and `enqueue` dominating the stage breakdown as in section 4. No `503`; the backlog drained in 2 s. This checks the script, not the gateway: the real figure must come from the target hardware.

**Laptop run (2026-10-14), not a capacity figure.** The same laptop, with a stack built from a fresh clone of the release tree; stages of 30 s from 50/s in steps of 25, 8 tenants, 1 KiB bodies. 50/s passed (p50 27 ms, p99 60 ms); 75/s broke the objective on latency alone (p50 40 ms, p99 338 ms, `persist` p99 about 200 ms, `enqueue` about 90 ms). Every request got `202`, no `503`, and the backlog stayed flat. The laptop was swapping (2.4 GB) with a browser open, so the tail is the PostgreSQL commit under memory pressure; the longer stages catch more of it than the smoke run's 8 s. A run started less than 3 minutes after `docker compose up` failed at 50/s already (p99 412 ms) while Elasticsearch was still starting: let the stack settle before measuring. The sizing figure still has to come from the target hardware, with the generator on a second host.

## Claims this project does **not** make

- **No sub-millisecond end-to-end claim.** Accepting a webhook durably includes a Redis round trip (idempotency), a database transaction (event + outbox), and a BullMQ enqueue; its latency is set by those, as §4 shows.
- **No "gigabytes per second" end-to-end claim.** HTTP framing alone reaches GiB/s (§1); JSON validation runs at ~400 MiB/s here; the gateway as a whole is bounded by storage.
- **No "zero-copy" or "no V8 allocations" claim** beyond what ADR-005 states: the body reaches JS without a copy in `external` mode; headers and metadata are copied into V8 strings.

## Reproducing

```bash
# native (C++ only)
cd packages/ingress-cpp && cmake --preset bench && cmake --build --preset bench && ./build/bench/ingress_bench --json > ../../bench/results-native.jsonl

# N-API + ingress loopback (after `pnpm build`)
node bench/napi-bench.mjs --seconds=5 --conns=32 --json > bench/results-napi.json

# end-to-end, against a running stack (docker compose up -d)
node bench/gateway-bench.mjs --api=http://localhost:3000 --ingress=http://localhost:8080 --rate=200 --seconds=20 --conns=16 --bytes=1024 --label=native-io_uring

# capacity: step load test until the objective breaks (run the generator on another host)
node bench/load-test.mjs --api=https://api.example --ingress=https://hooks.example --target=https://sink.example/hook --start=100 --step=100 --max=3000 --tenants=4 --out=load.json

# outbound delivery: fresh connection vs keep-alive pool (after `pnpm build`)
node bench/outbound-keepalive.mjs
```

Results vary with CPU frequency scaling, thermal state and background load. Compare configurations within one run, and pin the governor (`performance`) for publishable numbers.
