# PulseHook Polyglot Gateway — Implementation Plan

This is the plan approved before the polyglot work started (brief: `PulseHook_Polyglot_Gateway_Brief.md`, kept in the project's private documentation vault), kept as the record of intent. Where execution diverged, the change is noted inline. Verified status is in [`implementation-status.md`](implementation-status.md), and design rationale in [`architecture.md`](architecture.md).

## Starting point

The repository already contained a verified, TypeScript-only PulseHook:

- storage adapters for PostgreSQL and MongoDB behind one contract;
- outbox, idempotency and rate limits;
- an SSRF-safe worker with retry, circuit breaker, DLQ and replay;
- encryption, SSE, observability, dashboard, Docker, CI and docs.

So this is a **delta plan**. It adds a C++ native ingress as the real production request path, restructures the Rust package, adds benchmarks and sanitizers, and closes the gaps against the brief.

The brief quotes specification claims (POSIX shared-memory ring buffers, zero-copy, no V8 allocations, gigabytes per second). They were treated as **hypotheses to validate**, not requirements to fake.

## Decisions confirmed before starting

1. **Topology.** An in-process Node-API addon owns the webhook listening socket and runs its own io_uring thread(s), handing validated requests to NestJS. It is one process, so there is no shared memory (ADR-002, ADR-005).
2. **Dashboard: Next.js 15.5**, not 14. Next 14 has a critical RCE (GHSA-2xp9-vwfh-vxw4) with no 14.x fix.
3. **Docker.** A custom seccomp profile for the api container only (Docker default + `io_uring_setup/enter/register`), with an automatic epoll fallback when io_uring is denied.

## Environment facts (checked up front)

- Kernel 7.0 with io_uring enabled; gcc 15.2 with ASan/UBSan/TSan runtimes; Python 3.14; Docker 29.8, whose builtin seccomp profile blocks io_uring.
- Missing: cmake, ninja, clang, liburing headers, clippy.
- No sudo. So cmake and ninja come from a gitignored venv (`scripts/bootstrap-native-toolchain.sh`), and liburing is built from pinned source and linked statically.
- Without clang there is no libFuzzer; a seeded mutation test is used instead.

## Native ingress design

- **Request path.**
  1. The ingress thread accepts and parses with strict llhttp and limits.
  2. It routes, applies the content-type contract, and validates JSON with simdjson.
  3. A bounded ThreadSafeFunction hands the request to the Node main thread, where `NativeIngressService` calls the unchanged `IngestionService`.
  4. `respond()` pushes to an MPSC queue plus eventfd; the owning ingress thread sends the response.
- **Ports.** Management, SSE, `/health`, `/ready` and `/metrics` stay on Express (3000). The ingress listens on `INGRESS_PORT` (8080). With `INGRESS_MODE=native` the Express ingest route is not mounted.
- **Code layout.**
  - `core/` is pure C++20 with no Node-API, so it is testable standalone under sanitizers: EventLoop (io_uring and epoll), protocol driver, HttpParser, Router, JsonInspector, BufferBudget, ResponseQueue, RAII types.
  - `addon/` is node-addon-api with opaque 64-bit request ids.
  - `src/index.ts` is the typed wrapper.
- **Build.** CMake via cmake-js. llhttp 9.x, simdjson 3.x, liburing 2.14 and doctest are pinned by URL + SHA-256. `-Werror` applies to our sources. Presets: `release`, `asan-ubsan`, `tsan` (and `bench`).
- **Framing and limits** (brief §7).
  - Strict llhttp. TE+CL, duplicate CL, non-chunked TE, obs-fold, bare LF, CTL/NUL and a missing Host are rejected; any framing error → 400 + close.
  - No pipelined concurrency.
  - Line, header and body limits, with Content-Length checked before the body.
  - Header, body, idle and application timeouts; connection and in-flight caps.
- **simdjson boundary** (brief §8). It sees only complete framed bodies. JSON and `+json` are validated; form-encoded bodies are opaque; anything else gets 415. The raw bytes are what gets verified.
- **Memory ownership** (ADR-005). Copies are enumerated. There is an atomic body budget with 503 before the body is read. `external` and `copy` handoff were both benchmarked.
  - _Executed:_ `copy` became the default, because external buffers showed no speed benefit and held up to 27 MB of the budget waiting for GC.
- **Lifecycle.** Backend probe with fallback; graceful `close(grace)`; env cleanup hook; no C++ exception crosses Node-API.

## Other changes

- **Rust.** Renamed to `packages/crypto-rust`. The API was narrowed to `verifyHmacSha256` (never throws) and `hashSha256` (+ `signHmacSha256` for fixtures). Added tamper and malformed tests, a dudect-style timing test (`#[ignore]`) and `clippy -D warnings`.
- **Config.** `INGRESS_*` variables, validated fail-fast.
- **NestJS.** `NativeIngressService` starts and stops the ingress with the app. It maps requests to `IngestRequest` and responds through the shared `toHttpResponse` error mapping.
- **Outbox.** The `setInterval` poller is replaced by the BullMQ job `event.outbox-publish`, via a job scheduler producing one run per tick cluster-wide.
- **Metrics.** Renamed to the brief's names under `pulsehook_`. Added ingress metrics and `pulsehook_ingestion_stage_duration_seconds{stage}`.
- **Docker.** cmake and ninja in the build stage; the addon is compiled in-image; the seccomp profile applies to the api only; the api publishes 8080.
- **CI.** A native job (ASan+UBSan, TSan, addon build, addon tests); clippy; the E2E suites run through the ingress.
- **Dashboard.** An ingress panel on System health.
- **Benchmarks.** Native microbenchmarks; N-API crypto and ingress over loopback; end-to-end gateway latency with open and closed loops. All in `docs/performance.md`.

## Phases

Each phase ran format → lint → typecheck → unit → build → integration where applicable.

| Phase | Content                                                                                                                      | Result                   |
| ----- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| 0     | Native toolchain bootstrap                                                                                                   | done                     |
| 1     | crypto-rust rename + API, config, metric renames, `toHttpResponse` extraction, NestJS DI-binding test                        | done                     |
| 2     | C++ core: CMake + pinned deps, HTTP/JSON layers, budget, epoll then io_uring, doctest suites, mutation test, ASan/UBSan/TSan | done                     |
| 3     | Node-API addon, TS wrapper, addon tests over raw TCP                                                                         | done                     |
| 4     | NestJS integration, `event.outbox-publish`, E2E harness through the ingress (+415, smuggling, 413)                           | done                     |
| 5     | Worker: metric renames, outbox-publish consumer                                                                              | done                     |
| 6     | Dashboard ingress panel                                                                                                      | done (headless Chromium) |
| 7     | Observability wiring, Dockerfile, seccomp profile, compose, `verify-stack` via ingress, io_uring and epoll container runs    | done                     |
| 8     | CI, benchmarks, ADR-001…017, performance/security/operations/testing/README, status, security review                         | done                     |

## Risks identified up front, and what happened

| Risk                                                      | Outcome                                                                                                                                                                                    |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| io_uring kernel attack surface                            | Opened for the api container only; epoll is the documented hardened setting, and measured to cost little.                                                                                  |
| GC-dependent release of external buffers                  | Confirmed by measurement (up to 27 MB held); resolved by making `copy` the default.                                                                                                        |
| TSFN, shutdown and env-teardown races                     | Covered by TSan and by lifecycle tests (graceful and forced close, `process.exit`, worker-thread termination).                                                                             |
| Ingress might barely move end-to-end latency              | Confirmed: ~30 ms p50 end-to-end is ~70% database round trips; ingress choice is within noise end to end. The native layer is faster as an HTTP front end (loopback benchmark).            |
| Node's own llhttp symbols colliding with the vendored one | Found in addon testing (every request was rejected with the wrong error). Fixed with `-Bsymbolic --exclude-libs,ALL` and hidden visibility.                                                |
| CI kernels may block io_uring                             | Tests run epoll always and io_uring when the probe succeeds. The probe now checks the exact features used (cancel-by-fd, extended wait args), so old kernels fall back instead of failing. |
