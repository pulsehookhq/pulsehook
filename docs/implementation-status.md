# Implementation Status

This covers the polyglot gateway (brief: `PulseHook_Polyglot_Gateway_Brief.md`, kept in the project's private documentation vault), verified on 2026-09-18/19, and later changes as listed.

**Environment:** Linux 7.0 x64 (i5-8250U, capped at 1.6 GHz), Node 20.11, pnpm 9.15, gcc 15.2, rustc 1.98.1, CMake 3.31, Docker 29.8 with Compose v5.5.

Everything marked PASS was **executed**, and the commands are listed so the runs can be reproduced. Plan: [`implementation-plan.md`](implementation-plan.md). Design: [`architecture.md`](architecture.md).

## Commercial layer

Accounts, organizations with members and everything built on them were developed here on 2026-09-22 and moved to an extension in a separate repository on 2026-10-03. Their verification is recorded there.

## Implemented

| Area                   | What exists                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **C++ native ingress** | `packages/ingress-cpp`: C++20 Node-API addon in the API process that owns port 8080. It uses io_uring (liburing 2.14, with a capability probe) with an epoll fallback; strict llhttp 9.4.3 with smuggling rules and limits; routing; content-type contract; simdjson 3.13 DOM validation; a 64 MiB body budget; a bounded ThreadSafeFunction with 503 backpressure; timeouts; graceful and forced shutdown; an env cleanup hook; multi-thread `SO_REUSEPORT`. |
| **Rust crypto**        | `packages/crypto-rust`: async (Tokio) `verifyHmacSha256` (constant time, never throws) and `hashSha256` (+ `signHmacSha256` for fixtures); clippy-clean                                                                                                                                                                                                                                                                                                       |
| NestJS API             | `NativeIngressService` bridges the ingress to the unchanged `IngestionService`. There is one error mapping (`toHttpResponse`) for both paths, and the Express ingest route is unmounted in native mode. Also: management API, SSE, Swagger, health, readiness and metrics.                                                                                                                                                                                    |
| Repository abstraction | `StorageRepository` port; Prisma (PostgreSQL) and Mongoose (MongoDB) adapters; one shared 30-test contract; a NestJS DI-binding test per `DATABASE_URL` scheme                                                                                                                                                                                                                                                                                                |
| Redis                  | idempotency (`SET NX EX`), Lua token bucket, CAS circuit-breaker store, realtime pub/sub                                                                                                                                                                                                                                                                                                                                                                      |
| BullMQ                 | `event.delivery`, `event.replay`, `event.dlq-replay`, **`event.outbox-publish`** (a job scheduler producing one run per tick cluster-wide); deterministic job ids                                                                                                                                                                                                                                                                                             |
| Durable publication    | Transactional outbox (origin per row), API fast path, `event.outbox-publish` recovery                                                                                                                                                                                                                                                                                                                                                                         |
| Delivery worker        | rate limit → breaker → decrypt → SSRF-safe HTTP (pinned IP, per-hop redirect validation) → classify → persist → success, backoff or DLQ                                                                                                                                                                                                                                                                                                                       |
| Security               | AES-256-GCM envelopes with key rotation; SSRF/DNS-rebinding defense; scoped API keys; redaction plus a lint rule; seccomp profile for io_uring                                                                                                                                                                                                                                                                                                                |
| Observability          | Pino JSON (optional self-healing Elasticsearch shipping). Prometheus metrics use the brief's names (`pulsehook_webhook_ingestion_total`, `…_delivery_failures_total{category}`, `…_ssrf_blocked_total`, …), plus ingress metrics and `pulsehook_ingestion_stage_duration_seconds{stage}`                                                                                                                                                                      |
| Dashboard              | Next.js 15.5 BFF; System health shows the ingress (backend, in-flight, buffer budget, rejections by kind)                                                                                                                                                                                                                                                                                                                                                     |
| Docker                 | The api image compiles both addons in its build stage and exposes 3000 and 8080. Compose: api (io_uring seccomp profile, switchable to builtin), worker, dashboard, postgres, mongo, redis, elasticsearch, migrate, echo                                                                                                                                                                                                                                      |
| CI                     | quality (format, build incl. both addons, clippy, lint, typecheck, cargo test, unit, audit); **native** (ASan+UBSan, TSan, addon build and tests); integration + E2E (incl. worker crash recovery); **fuzz** (libFuzzer + ASan + UBSan on clang 18: HTTP request path, JSON inspector); docker image build + compose validation (both seccomp modes)                                                                                                          |
| Benchmarks             | `packages/ingress-cpp/bench/parse_bench.cpp`, `bench/napi-bench.mjs`, `bench/gateway-bench.mjs`; results in `bench/results-*` and [`performance.md`](performance.md)                                                                                                                                                                                                                                                                                          |
| Docs                   | README; architecture (ADR-001…017); security; operations; testing; performance; plan; this file; READMEs for both native packages                                                                                                                                                                                                                                                                                                                             |

## Tests executed (final run)

The run started from `turbo run clean`, so all build output (including native build trees) was removed first.

| Command                                                      | Result                                                                                                                                                                                                                                           |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm build`                                                 | 12/12 tasks: napi-rs release build, cmake-js addon build (pinned sources fetched and SHA-256-checked), Prisma generate, tsc, Next.js build                                                                                                       |
| `pnpm format:check`                                          | all files formatted                                                                                                                                                                                                                              |
| `turbo run lint --force`                                     | 22/22, 0 warnings                                                                                                                                                                                                                                |
| `turbo run typecheck --force`                                | 22/22, test files included                                                                                                                                                                                                                       |
| `PULSEHOOK_REQUIRE_NATIVE=1 turbo run test:unit --force`     | **225 passed**: security 90, config 27, core 25, **ingress-cpp addon 24**, worker 17, api 13, observability 10, **crypto-rust 8** (+ smoke), queue 6, dashboard 3, storage 2                                                                     |
| `cargo test` (crypto-rust)                                   | 10 passed, 1 ignored (the timing test, run by hand in release: Welch t = −1.01)                                                                                                                                                                  |
| `cargo clippy --all-targets -- -D warnings`                  | clean                                                                                                                                                                                                                                            |
| `ctest --preset asan-ubsan` (ingress core)                   | **52 cases / 3 909 assertions passed** under AddressSanitizer + UndefinedBehaviorSanitizer (`-fno-sanitize-recover=all`); socket tests ran on **epoll and io_uring**                                                                             |
| `ctest --preset tsan` (ingress core)                         | **52 cases / 3 909 assertions passed** under ThreadSanitizer; epoll and io_uring                                                                                                                                                                 |
| `turbo run test:integration`                                 | queue 21 (Redis primitives 19, outbox-publish scheduler 2); storage 70 (PostgreSQL contract 30, MongoDB 34, factory 6); api DI binding 4; **E2E through the native ingress: 50** (PostgreSQL pipeline 29, MongoDB pipeline 8, native ingress 13) |
| `pnpm audit --prod --audit-level critical`                   | passes: 0 critical, 0 high (6 moderate, 1 low transitive)                                                                                                                                                                                        |
| Dashboard in headless Chromium (Playwright, against compose) | login; System health renders "Native C++ ingress · port 8080 · I/O backend io_uring · 1 thread · running" with live counters; 0 console errors; the admin key is absent from the page                                                            |

## Docker validation

These are the final images, built from the final source.

```bash
docker compose down -v
docker compose build                  # api (compiles Rust + C++ addons in-image), worker, dashboard, migrate: all built
docker compose up -d
docker compose ps                     # 8 services healthy; migrate exited 0
curl localhost:8080/healthz           # {"status":"ok","backend":"io_uring"}
EXPECT_INGRESS_BACKEND=io_uring node scripts/verify-stack.mjs                        # 24/24 checks passed
API_SECCOMP_PROFILE=builtin docker compose up -d api                                  # api log: backend epoll, ioUringErrno 1 (EPERM)
EXPECT_INGRESS_BACKEND=epoll node scripts/verify-stack.mjs                           # 24/24 checks passed
docker compose up -d api && docker compose stop api worker dashboard                  # exit codes 0 / 0 / 0
```

**What `verify-stack` exercises.** It sends webhooks to the **native ingress on 8080** and management calls to 3000, and checks:

- `/health`, `/ready`, `/metrics` and management auth;
- ingress mode and backend;
- route separation between the two ports;
- `415`, `400 MALFORMED_BODY`, `413` with no body sent, and TE+CL smuggling → `400` + close, over raw TCP;
- a signed webhook → persisted → queued → worker → SSRF check → delivered (HTTP 200, 33 ms end to end);
- duplicate, bad signature, `503 → 503 → 200` retry, `400` → DLQ;
- SSRF: metadata, private address, redirect into metadata;
- DLQ replay;
- SSE with a single-use ticket;
- ingestion, delivery, DLQ, retry, ingress and stage metrics;
- a secret scan of all container logs.

**Graceful shutdown.** The API logged `shutdown signal received` → `native ingress closed` → `infrastructure connections closed`, so the ingress drains while Redis and the database are still connected. The worker logged `worker shutting down` → `worker stopped`. All exited 0.

**Earlier in this round** (same compose stack, images before the final review fixes):

- the end-to-end benchmarks in all three ingress modes (`performance.md` §4);
- `INGRESS_MODE=node`, where port 8080 is closed and webhooks go through Express;
- the dashboard check in headless Chromium.

## Verification round 2026-09-19 (publication, fuzzing, crash recovery, MongoDB in compose)

This round closed the four items that were NOT VERIFIED. The same day the code was first pushed to a private GitHub repository (default branch `main`), the predecessor of this one; the pull request and run numbers below refer to it.

| What                                                                                      | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub Actions, first push to `main` (run 35429011688)                                    | **4/4 jobs passed**: quality 3 min, integration + E2E 3 min, native sanitizers 1 min, docker 4 min                                                                                                                                                                                                                                                                                                                                                       |
| GitHub Actions, PR #1 (run 35430134861)                                                   | **5/5 jobs passed**, including the new `fuzz` job (HTTP target 5.0 M runs and JSON target 16.0 M runs in 4 min each, no findings) and integration with **E2E 51/51** (the crash test took 67 s on the runner)                                                                                                                                                                                                                                            |
| libFuzzer, local (clang 18.1.3 in an `ubuntu:24.04` container, the CI runner's toolchain) | The first run tripped the harness's own segmentation check on a message with two defects: a harmless difference in which error rejects it, so the check was narrowed to what is accepted. The second run found a real gap: a **repeated `Transfer-Encoding` line was accepted** when the last one said `chunked`. After the fix: HTTP target 2.2 M runs in 5 min, JSON target 4.0 M runs in 2 min, no findings                                           |
| `ctest --preset asan-ubsan`                                                               | **52 cases / 3 921 assertions passed** (the smuggling suite gained the repeated-`Transfer-Encoding` cases)                                                                                                                                                                                                                                                                                                                                               |
| `worker-crash.e2e.test.ts`                                                                | **passed** (62 s): a worker process is SIGKILLed while its request is at the downstream; a replacement worker recovers the stalled job and delivers it under the same `Idempotency-Key`; one attempt recorded; nothing dead-lettered                                                                                                                                                                                                                     |
| MongoDB mode in Docker Compose                                                            | A second compose project beside the main one (`COMPOSE_PROJECT_NAME=pulsehook-mongo-verify`, `DATABASE_URL=mongodb://mongo:27017/pulsehook?replicaSet=rs0`, `APP_SUBNET=172.30.0.0/24`, ports 13000/18080), from images built from the published code: api and worker log `databaseDriver: mongodb`, ingress on io_uring, **`verify-stack` 24/24**. MongoDB held the run's 8 events, 11 attempts and 4 DLQ entries; the stack's PostgreSQL held 0 events |
| `PULSEHOOK_REQUIRE_NATIVE=1 pnpm test:unit`                                               | 225 passed (21/21 tasks)                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm lint`, `pnpm typecheck`, `pnpm format:check`                                        | 22/22, 22/22, clean                                                                                                                                                                                                                                                                                                                                                                                                                                      |

## Acceptance status

| Criterion (brief §37/§38)                                   | Status   | Evidence                                                                                                                                                                                    |
| ----------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C++ native ingress is the production webhook path           | **PASS** | Compose api logs `native ingress listening … backend io_uring`. `verify-stack` sends all webhooks to 8080 and confirms the ingest route is absent on 3000. All E2E webhooks go through it.  |
| io_uring used when allowed; epoll fallback otherwise        | **PASS** | Container with the custom seccomp profile: `io_uring`. With `API_SECCOMP_PROFILE=builtin`: `ioUringErrno: 1` → `epoll`, and `verify-stack` 24/24 on both.                                   |
| HTTP framing, request smuggling, malformed HTTP             | **PASS** | Parser suite (TE+CL, duplicate CL, repeated TE, bad TE, obs-fold, bare LF, CTL/NUL, no Host, version, upgrade, garbage), mutation test, libFuzzer (CI), E2E and `verify-stack` over raw TCP |
| Limits (line, headers, body, connections, timeouts, memory) | **PASS** | C++ limit and socket tests (414/431/413 before body, 408, 503 budget/in-flight/app timeout, max connections), addon tests, E2E 413 with no body sent                                        |
| simdjson boundary and content-type contract                 | **PASS** | JSON inspector tests; addon, E2E and `verify-stack` 415 / 400 `MALFORMED_BODY`                                                                                                              |
| Memory ownership / buffer budget                            | **PASS** | Budget returns to 0 on every path (C++ and addon tests, both body modes); retention measured (`performance.md` §3)                                                                          |
| Native memory safety and thread safety                      | **PASS** | ASan+UBSan and TSan clean on the full core, including both event loops over real sockets                                                                                                    |
| Native addon lifetime (shutdown, env teardown)              | **PASS** | Addon tests: graceful and forced close, repeated start/stop, `process.exit` without close, worker-thread termination with a request in flight                                               |
| Rust crypto: constant time, malformed input, clippy         | **PASS** | `cargo test` (10), clippy clean, Welch t = −1.01, Node tests (event loop not blocked)                                                                                                       |
| NestJS API; repository abstraction; DI binding              | **PASS** | DI-binding integration test (both schemes), contract suites                                                                                                                                 |
| PostgreSQL adapter; MongoDB adapter                         | **PASS** | 30-test contract on both; E2E in both modes through the ingress                                                                                                                             |
| Redis idempotency (atomic)                                  | **PASS** | 50-way concurrency test; concurrent HTTP duplicates in E2E                                                                                                                                  |
| BullMQ; durable publication (`event.outbox-publish`)        | **PASS** | Scheduler integration test (one run per tick across 3 workers); outbox crash-recovery E2E on both databases                                                                                 |
| Delivery worker; retry/backoff; circuit breaker             | **PASS** | E2E (500/503 → success, timeout → exhaustion → DLQ, breaker stops calls), Redis breaker concurrency test, `verify-stack`                                                                    |
| SSRF defense; DNS-rebinding mitigation; redirect validation | **PASS** | Security unit and socket suites, E2E, `verify-stack` (metadata, private IP, redirect into metadata)                                                                                         |
| AES-256-GCM, integrity, rotation                            | **PASS** | Unit tests; ciphertext checked in both DBs; tampering → DLQ, never delivered                                                                                                                |
| DLQ; replay                                                 | **PASS** | E2E (DLQ replay, manual replay, audit), `verify-stack`, dashboard UI (previous round)                                                                                                       |
| Next.js dashboard; SSE updates                              | **PASS** | Headless Chromium (this round: System health with the ingress panel; previous round: live SSE feed and all pages); SSE E2E + `verify-stack`                                                 |
| Prometheus metrics (brief names, bounded labels)            | **PASS** | E2E and `verify-stack` assert `pulsehook_webhook_ingestion_total`, `…_delivery_*`, `…_dlq_total`, `…_ingress_*`, `…_ingestion_stage_duration_seconds`                                       |
| Pino structured logs; no secrets in logs                    | **PASS** | E2E log scans (3 suites), container log scan (`verify-stack`), lint rule                                                                                                                    |
| Elasticsearch integration                                   | **PASS** | Shipping on in compose (ES indexing measured during benchmarks). Outage and recovery were verified live in the previous round; that code is unchanged.                                      |
| `/health`, `/ready`, `/metrics` work                        | **PASS** | `verify-stack`, E2E                                                                                                                                                                         |
| Valid, duplicate, invalid signature, large payload          | **PASS** | `verify-stack` + E2E through the native ingress                                                                                                                                             |
| Transient 500, timeout, permanent 400, DLQ, replay          | **PASS** | `verify-stack` (503 → 200, 400 → DLQ, replay) + E2E (500 → success, timeout → DLQ)                                                                                                          |
| SSRF destination, redirect to private IP                    | **PASS** | `verify-stack` + E2E                                                                                                                                                                        |
| Docker Compose starts from clean state                      | **PASS** | `docker compose down -v && build && up -d`, all services healthy (see above)                                                                                                                |
| Graceful shutdown                                           | **PASS** | Container stop exit codes (see above); ingress drain tests                                                                                                                                  |
| Unit, integration, E2E tests                                | **PASS** | See "Tests executed"                                                                                                                                                                        |
| Performance measurements (p50/p95/p99/p99.9, methodology)   | **PASS** | [`performance.md`](performance.md): native, N-API/ingress and end-to-end, with raw results in `bench/`                                                                                      |
| Documentation (ADR-001…017 etc.)                            | **PASS** | `docs/`                                                                                                                                                                                     |
| CI workflow                                                 | **PASS** | Runs on GitHub Actions. The first run on `main` passed all 4 jobs; the predecessor repository's PR #1 added the `fuzz` job (see the verification round above)                               |
| Worker crash mid-delivery loses nothing                     | **PASS** | `worker-crash.e2e.test.ts`: a worker process is SIGKILLed with its request in flight; a replacement recovers the stalled job and delivers it under the same `Idempotency-Key`; no DLQ       |
| MongoDB mode inside compose                                 | **PASS** | A second compose project in MongoDB mode on io_uring: `verify-stack` 24/24, and the data was confirmed in MongoDB                                                                           |
| Coverage-guided fuzzing of the parser                       | **PASS** | The libFuzzer `fuzz` CI job (clang 18, ubuntu-24.04) covers the HTTP request path and the JSON inspector. It found and fixed the repeated-`Transfer-Encoding` gap                           |

## Deviations from the brief

1. **In-process addon instead of shared-memory ring buffers.** It runs in one process, so the ThreadSafeFunction queue is the ring (ADR-002).
2. **"Zero-copy / no V8 allocations" stated exactly.** There is one body `memcpy` in C++, and headers are copied into V8 strings. `copy` body mode is the default, because the zero-copy `external` mode gave no speed benefit and held up to 27 MB of native memory until GC (ADR-005).
3. **The Rust crypto is slower per call than `node:crypto`** on this CPU (Tokio hop + portable SHA-256), and is kept for event-loop isolation and its safety properties (ADR-006).
4. **Next.js 15.5 instead of 14** (critical RCE in 14.x).
5. **The Express ingest route is unmounted in native mode**, with a 415 content-type contract, and one error format for both ingress paths.
6. **The outbox poller became the BullMQ job `event.outbox-publish`** (job scheduler).
7. **libFuzzer runs in CI, not on the development machine** (no clang there). Until 2026-09-19 a seeded mutation test was the only fuzzing; it still runs on every build (gcc).
8. **The operator CIDR allowlist for private destinations**, **DNS errors retryable**, and **in-process Elasticsearch shipping** carry over from the previous round (ADR-011, ADR-014; `operations.md`).

## Bugs found and fixed during this round

- **Symbol interposition.** Node's own llhttp symbols were bound instead of the addon's vendored llhttp (different struct layout), so every request was rejected. Fixed with `-Bsymbolic`, `--exclude-libs,ALL` and hidden visibility.
- **Wasted zero-fill.** The body buffer was zero-filled before being overwritten. Removing that took the 256 KiB parse from 49 µs to 29 µs at p50, and only the simdjson padding is zeroed now.
- **The io_uring probe accepted kernels that lack cancel-by-fd or extended wait args.** It now tests exactly those features, so older kernels fall back to epoll.
- **A missing null check.** `io_uring_get_sqe` in the probe was unchecked; `-Wnull-dereference` at `-O3` caught it.
- **A thread-join race.** Two threads could `join()` the same ingress threads (`close()` vs env teardown); joining is now serialized.
- **A process-killing exception path.** A synchronous throw in the ThreadSafeFunction callback, or a rejection from sending a response, could crash the API. Both are now guarded.
- **Shutdown order.** The ingress now drains in `beforeApplicationShutdown`, before Redis and the database close.
- **The raw-body parser stayed mounted on port 3000 in native mode.** It is now mounted only for `INGRESS_MODE=node`.
- **Missing native outputs in the turbo cache.** Native binaries were not declared as build outputs, so a cache hit left the addons missing. `test:unit` did not depend on the package's own build.
- **Empty builds after deleting `dist`.** `tsc` incremental build-info lived outside `dist/`, so deleting `dist` produced an empty build. It now lives in `dist/`.
- **Silently skipped addon tests.** A missing addon skipped the tests instead of failing them. `PULSEHOOK_REQUIRE_NATIVE=1` is set in CI.
- **A port collision in E2E.** The tenant-isolation test's second API instance claimed port 8080.
- **A broken `node:http` benchmark baseline.** The first comparison was invalid: chunked responses were misparsed. The baseline now sends `content-length`, and a like-for-like `JSON.parse` baseline was added.

## Known limitations

- **At-least-once delivery.** Consumers must deduplicate on `Idempotency-Key`.
- **The native ingress speaks plain HTTP/1.1 and runs in the API process.** TLS terminates upstream, and a native crash takes down the API.
- **End-to-end latency** (~30 ms p50 on the benchmark laptop) is about 70% database round trips. The native layers contribute about 1 ms ([`performance.md`](performance.md) §4).
- **io_uring requires opening three syscalls in seccomp** (api container only). Hardened deployments should use the builtin profile (epoll).
- **Fuzzing is time-boxed:** 4 minutes per target per CI run, with the corpus carried between runs. There is no continuous fuzzing service.
- **The crash test covers PostgreSQL mode.** Stalled-job recovery lives in BullMQ and Redis, so it does not depend on the database adapter.
- **Build and key-management constraints.** Keys come from environment variables (no KMS integration). Native modules are built per platform, and the C++ ingress is Linux-only.
- **Replay freshness checks exist only for Stripe.** Other providers rely on idempotency.
- **Only the first validated DNS address is dialed.**
