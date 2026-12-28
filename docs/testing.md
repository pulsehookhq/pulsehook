# PulseHook Testing Strategy

**Principle:** pure logic is unit-tested; every infrastructure boundary (PostgreSQL, MongoDB, Redis, BullMQ, real HTTP sockets) is tested against **real** instances. There are no mocks of databases, Redis or BullMQ (spec §24). Ephemeral infrastructure comes from [Testcontainers](https://testcontainers.com), so Docker must be running for integration and E2E suites.

## Commands

```bash
./scripts/bootstrap-native-toolchain.sh   # once: cmake + ninja into .tools/ (no sudo), rustup clippy
export PATH="$PWD/.tools/venv/bin:$HOME/.cargo/bin:$PATH"

pnpm install
pnpm build                    # Rust addon (napi-rs), C++ ingress addon (cmake-js), TypeScript
pnpm test:unit                # all unit suites incl. the native ingress addon over raw TCP (turbo)
pnpm test:integration         # Testcontainers suites + end-to-end pipeline (turbo)
pnpm lint && pnpm typecheck   # typecheck includes test files

# Rust
cargo test   --manifest-path packages/crypto-rust/Cargo.toml
cargo clippy --manifest-path packages/crypto-rust/Cargo.toml --all-targets -- -D warnings
cargo test   --manifest-path packages/crypto-rust/Cargo.toml --release -- --ignored constant_time   # timing (not a gate)

# C++ ingress core under sanitizers (both backends exercised when io_uring is available)
cd packages/ingress-cpp
cmake --preset asan-ubsan && cmake --build --preset asan-ubsan && ctest --preset asan-ubsan
cmake --preset tsan       && cmake --build --preset tsan       && ctest --preset tsan

# libFuzzer (needs clang + libclang-rt-18-dev; this is what the CI `fuzz` job runs)
cmake --preset fuzz && cmake --build --preset fuzz
./build/fuzz/http_request_fuzz -max_total_time=240 -dict=fuzz/http.dict build/fuzz/corpus/http fuzz/corpus/http
./build/fuzz/json_inspector_fuzz -max_total_time=240 build/fuzz/corpus/json fuzz/corpus/json

# individual suites
pnpm --filter @pulsehook/storage test:integration   # PG + Mongo contracts (data plane + control plane), factory
pnpm --filter @pulsehook/queue   test:integration   # Redis primitives, BullMQ, outbox-publish scheduler, control-plane primitives
pnpm --filter @pulsehook/api     test:integration   # NestJS DI binding of StorageRepository per DATABASE_URL
pnpm --filter @pulsehook/testing test:e2e           # every E2E suite, 4 files at a time (needs `pnpm build`, incl. the dashboard)

# against a running `docker compose` stack
node scripts/verify-stack.mjs                       # EXPECT_INGRESS_BACKEND=io_uring|epoll to assert the backend
# a second stack (e.g. MongoDB mode, see operations): API_URL=… INGRESS_URL=… ECHO_URL=… node scripts/verify-stack.mjs
```

`PULSEHOOK_REQUIRE_NATIVE=1` (set in CI) makes the addon suite fail instead of skipping when the addon has not been built.

## Suites

### Unit

| Package                      | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Tests                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- |
| `core`                       | retry classifier, bounded exponential backoff with jitter, circuit-breaker state machine (incl. stale-probe recovery); control plane: the permission vocabulary and `AccessRules` (operator grants, platform support, API-key scopes, suspension exemptions, refused declarations), policy compilation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 37                          |
| `config`                     | env parsing, `DATABASE_URL` driver resolution (an unparsable URL never appears in the error), fail-fast on missing/invalid/insecure-in-production values, scoped keys, CIDR allowlist, `INGRESS_*` parsing and cross-checks (budget ≥ body limit, ingress port ≠ API port), organization policy settings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 32                          |
| `platform`                   | audit metadata sanitization (secret-bearing keys dropped at any depth, bounds); an open build compiles an organization's policy from the configured limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 6                           |
| `crypto-rust`                | Rust (`cargo test`, 10): RFC 4231 cases 1/2/6, every byte of the tag tampered, malformed/empty/wrong-length signatures return `false` (never throw), different payload/secret, FIPS SHA-256 vectors; `#[ignore]` dudect-style Welch t-test (t = −1.01). Node (8): hex/base64 wrappers reject non-canonical encodings, parity with `node:crypto`, **timers keep firing during a large hash** (off the event loop)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 10 + 8 + smoke              |
| `ingress-cpp` (Node)         | the **compiled addon over raw TCP** on both backends: backend selection, exact body bytes and header delivery, JSON hints, form bodies, 400/404/405/413/415 and smuggling answered in C++ without dispatch, 408 header timeout, 503 app timeout with stale late response, buffer budget in both body modes (GC-observed for external), graceful close with in-flight request, forced close after grace, 3 threads on one port, **backpressure 503 when the JS queue is full**, repeated start/stop, **env teardown on `process.exit` and worker-thread termination**                                                                                                                                                                                                                                                                                                                                                                       | 24                          |
| `security`                   | AES-GCM envelopes (round-trip, unique IV, tamper detection, rotation, unknown key), CIDR/IP blocklists (IPv4/IPv6/mapped/NAT64/metadata), SSRF validation (DNS answers, fail-closed mixed answers, pinning, allowlist, hard-blocks, IPv6 literals, DNS-error classification), pinned outbound client over **real loopback sockets** (redirects, redirect-to-metadata, size cap, truncation, timeouts), GitHub/Stripe/Shopify/generic verifiers; passwords (scrypt), API-key format and constant-time match                                                                                                                                                                                                                                                                                                                                                                                                                                 | 95                          |
| `queue`                      | job contract, outbox publisher control flow (pending-on-failure, origin propagation, poison rows)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 6                           |
| `ingress-cpp` (C++, doctest) | llhttp wrapper: any segmentation, no consumption of pipelined bytes, chunked de-chunking, 100-continue; **smuggling** (TE+CL, duplicate CL, repeated TE, non-chunked TE, obs-fold, bare LF, CTL/NUL, missing Host, bad version/upgrade, garbage, bad method); **limits** (414/431/413 before body, chunked totals); body admission (503 before buffering); router; simdjson inspector + content-type contract; buffer budget incl. 8-thread concurrency; timer heap; **3000 seeded mutated requests**; **protocol driver over real sockets on io_uring and epoll** (keep-alive, HEAD, pipelining, dispatch, 404/405/415/400/413, 503 budget/in-flight/sink-full, smuggling close, chunked, 100-continue, 408, idle close, 503 app timeout + stale response, max connections, requests per connection, graceful and forced stop, 50 concurrent connections, 300 KiB bodies, response-splitting filter). Runs under **ASan+UBSan and TSan**. | 52 cases / 3 921 assertions |
| `observability`              | structured JSON fields, redaction of headers/secrets/payloads, unreachable ES does not break logging, self-healing ES stream (reconnect after `error`/`insertError`, factory failure, backlog cap), metric rendering, no high-cardinality labels                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 10                          |
| `storage`                    | cursor encoding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 2                           |
| `api`                        | API-key resolution (constant-time digests, near-miss keys), roles, tenant scope, bearer parsing, target URL/header validation (CRLF injection, reserved headers, credentials in URL)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 13                          |
| `worker`                     | failure classification for every retryable/permanent HTTP status and network error code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 17                          |
| `dashboard`                  | session sealing (round-trip, expiry, tamper, foreign key, malformed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 3                           |
| `testing`                    | package exports: each declared entry resolves, and deep imports into a package's build output are refused (`ERR_PACKAGE_PATH_NOT_EXPORTED`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 17                          |

### Integration (Testcontainers)

| Suite                            | Infrastructure                                                          | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storage` PostgreSQL contract    | `postgres:16-alpine` + committed migrations via `prisma migrate deploy` | 30 behavioral contract tests: CRUD, pagination without overlap, event+outbox atomicity (only active targets), idempotency (null on duplicate, per-tenant scope), outbox transitions and origin, delivery attempts, DLQ, replay audit, NotFound semantics                                                                                                                                                                                                                                                           |
| `storage` MongoDB contract       | `mongo:7` single-node replica set                                       | the **same 30 tests**, plus schema/index initialization, restart idempotency, ping after disconnect, and **standalone mongod rejected** with `ConfigurationError`                                                                                                                                                                                                                                                                                                                                                  |
| `storage` factory                | both                                                                    | `DATABASE_URL` → config driver → adapter → live connection, for each scheme; unsupported scheme/driver fails at bootstrap                                                                                                                                                                                                                                                                                                                                                                                          |
| `queue` Redis                    | `redis:7-alpine`                                                        | idempotency: first/duplicate, per-tenant namespace, **50 concurrent duplicates → exactly 1 winner**, TTL expiry, release, event-id annotation, **fails closed on Redis outage**; token bucket: capacity, refill, **atomic under 40 concurrent consumers**, scope independence, **fails open on outage**; circuit breaker: opens at threshold, shared across instances, **exactly one half-open probe among 10 concurrent workers**, close/re-open; BullMQ: deterministic-jobId dedupe, retries with custom backoff |
| `queue` outbox-publish job       | `redis:7-alpine`                                                        | three workers upserting the same job scheduler → **one run per tick cluster-wide** (unique job ids), re-upsert replaces instead of duplicating, manual catch-up runs deduplicated                                                                                                                                                                                                                                                                                                                                  |
| `api` DI binding                 | PostgreSQL + MongoDB + Redis                                            | the **compiled NestJS app** binds `StorageRepository` to `PostgresStorageRepository` for `postgresql://` and `MongoStorageRepository` for `mongodb://` and reports ready; unsupported scheme and missing `DATABASE_URL` fail configuration                                                                                                                                                                                                                                                                         |
| `storage` control-plane contract | both databases, same migrations                                         | organizations (unique slug, statuses), projects and environments, API keys, audit logs, and the data-plane behaviour the control plane relies on (environment-scoped fan-out, events and attempts read back as facts). The commercial storage has its own contract suite in the private repository (ADR-027)                                                                                                                                                                                                       |
| `queue` control-plane primitives | `redis:7-alpine`                                                        | 13 tests: policy cache (shared through Redis, single-flight, **a load racing an invalidation never writes back**, `invalidateAll` epoch), quota counter (seed once, **atomic hard cap under concurrency**, release, thresholds once, fails open), concurrency limiter, control bus, session store, control-plane job schedulers                                                                                                                                                                                    |

### End-to-end (`packages/testing/src/e2e`)

Runs the **compiled** API (`createApiApp`) and worker runtime in-process against real containers, plus a real scriptable downstream HTTP server. The API runs with `INGRESS_MODE=native`: **every webhook in every E2E suite enters through the C++ ingress** on an ephemeral port, while management calls go to the Express port.

`pipeline.e2e.test.ts` — PostgreSQL mode (34 tests):

- health, readiness, metrics, status (auth required), worker readiness
- happy path: signature → idempotency → encrypted persistence (ciphertext checked in the DB) → queue → worker → pinned SSRF-checked delivery (body, `Idempotency-Key`, decrypted custom header) → attempt persisted → status `delivered` → metrics
- malformed signature → 401, nothing persisted, nothing delivered
- duplicate → 200 + same event id, delivered once; 10 concurrent duplicates → exactly one 202
- oversized payload → 413
- transient 500/503 → retried with measured exponential backoff → success
- permanent 400 → no retry → DLQ
- timeout → retried to exhaustion → DLQ
- SSRF: metadata address, loopback outside allowlist, **redirect into metadata** (redirect-stage metric)
- DLQ replay after the target is fixed (history kept, `isReplay`, replay audit row), manual replay, cross-tenant replay rejected
- **encryption tampering** in the database → DLQ `payload_integrity`, never delivered, admin payload view fails closed
- **outbox crash recovery** (committed but never enqueued → the `event.outbox-publish` job delivers it)
- circuit breaker opens, the target stops being called, state exposed via API and metrics
- authn/authz: missing/wrong key, signature is not an admin credential, viewer role limits, **tenant isolation (404)** with a scoped key
- SSE: forged ticket rejected, stream receives `event.received` + `delivery.attempted`, no ciphertext in events, **ticket single-use**
- structured logs with correlation ids and audit lines; **no secrets or payloads anywhere in the captured logs**
- **delivery keep-alive** (ADR-024): twelve deliveries to one endpoint use at most four sockets;
- **source cache** (ADR-025): repeated webhooks hit the cache, and a source revoked while cached is refused on the very next webhook, then accepted again once reactivated

`pipeline-mongo.e2e.test.ts` — MongoDB mode (8 tests): adapter binding and readiness, delivery with encryption at rest (checked in Mongo), concurrent duplicate handling (Redis + unique index), retry, DLQ + DLQ replay, outbox recovery, SSRF, log hygiene.

`ingress.e2e.test.ts` — native ingress in the full stack (13 tests):

- `/api/v1/status` reports the ingress and its backend;
- the ingest route is **not** on the management port, and management routes are not on the ingress port;
- signed webhook → persisted → delivered;
- 401 in the shared error format;
- duplicate → 200;
- `415` and `400 MALFORMED_BODY` before verification;
- `413` from `Content-Length` with **no body sent**;
- **TE+CL smuggling → 400 + close** and bare-LF framing → 400, over raw TCP;
- ingress and stage metrics under the brief's names;
- no bodies or secrets in the logs.

`open-edition.e2e.test.ts` — the open build on PostgreSQL (6 tests): a signed webhook delivered end to end, a bad signature refused, an API key issued and accepted through the tenancy routes, the account and member-organization routes not mounted (404), and a `phs_` session token refused.

`extension.e2e.test.ts` — every extension seam on PostgreSQL (10 tests), through a test-only extension (`sample-extension.ts`, loaded as compiled by tsc): its migration runs after the gateway's and before the API; a limits provider's cap and switch answer 402 and its ingest block answers with the provider's own code and status; a quota gate refuses the webhook after the allowance; the edition's permissions work for operator keys and API-key scopes, and a scope that is not one is refused (400); its users authenticate with its session tokens and get what their role grants (404 on another organization); a permission declared allowed while suspended still works while the gateway's mutations get 403 `ORGANIZATION_SUSPENDED`; its own audit action is recorded; a scheduled job reads events and attempts through the facts reader; and a raw-body route receives the exact bytes.

`operator-console.e2e.test.ts` — the production dashboard build (Next.js standalone server) against the open build (5 tests): a visitor without a session is sent to the key sign-in; an operator sees the overview, tenants, system health, a tenant's events, sources, targets and dead letters, and an event's attempts; a customer API key lands in its own organization; the account, organization and platform pages do not exist (404); no key or signing secret appears in any page.

`worker-crash.e2e.test.ts` — worker crash mid-delivery (1 test on each database adapter, about 60 s on PostgreSQL and 90 s on MongoDB, added for MongoDB on 2026-09-24):

- the in-process worker is stopped, and a **real worker process** (`apps/worker/dist/main.js`) takes the delivery;
- it is **SIGKILLed** while its request is at the downstream, so no shutdown hook runs, and the test checks that the killed attempt left no outcome;
- a replacement worker recovers the stalled job (lock expiry plus BullMQ's 30 s stalled check) and delivers it: the downstream sees the event twice under one `Idempotency-Key`, one attempt is recorded, nothing is dead-lettered, and the killed process logged no secret.

The end-to-end suites for the commercial layer (`control-plane.e2e.test.ts`, `control-plane-mongo.e2e.test.ts` and `dashboard.e2e.test.ts`) and the fake Stripe and identity provider they use moved to the private repository `pulsehook-cloud` (`packages/e2e`), which runs them with its own edition through the harness's `startStack` options; the dashboard suite runs against its customer console (`apps/console`) (ADR-026). The suites here run the open build.

`worker-lifecycle.e2e.test.ts` — 30 worker start→stop cycles against real PostgreSQL and Redis, with no unhandled rejection allowed. BullMQ checks the Redis version on its own blocking connection asynchronously, and closing a worker before that check finished used to leave an unhandled `Connection is closed.` (found by CI on `main`, 2026-09-19). `WorkerRuntime.start()` now returns only after every BullMQ worker is ready.

### Stack verification (`scripts/verify-stack.mjs`)

Runs against a live `docker compose` stack. It sends webhooks to port 8080 and management calls to port 3000, and checks 28 things:

- health, readiness, metrics and auth;
- the ingress mode and backend;
- route separation between the two ports;
- 415, 400, 413 and smuggling over raw TCP;
- signed ingestion → delivery to the echo consumer;
- duplicate, bad signature, 503 retry → success, 400 → DLQ;
- SSRF (metadata, private address, redirect into metadata);
- DLQ replay;
- SSE with a single-use ticket;
- metrics, including the ingress and stage series;
- a scan of all container logs for secrets, including the control-plane leg's own credentials.

On 2026-09-24 it passed 28/28 against a separate compose project built from the branch (Node 22 images), on io_uring and on epoll (see the procedure in operations for running a second stack beside the first, and give the second stack its own image tags with a compose override so the first stack's images are not retagged). It was run with the io_uring seccomp profile (`EXPECT_INGRESS_BACKEND=io_uring`) and with Docker's builtin profile (`EXPECT_INGRESS_BACKEND=epoll`). On 2026-09-19 it also passed 24/24 against a second stack in MongoDB mode.

### Fuzzing (libFuzzer, CI `fuzz` job)

Two coverage-guided targets live in `packages/ingress-cpp/fuzz/`. The `fuzz` preset builds them with clang (libFuzzer + ASan + UBSan; llhttp and simdjson are instrumented too). The CI job runs each for 4 minutes on GitHub's `ubuntu-24.04` runners, starting from the seeds plus the corpus cached from earlier runs, and uploads any crashing input. A **nightly workflow** (`.github/workflows/fuzz-nightly.yml`, 03:17 UTC and on demand, 30 minutes per target by default) runs both targets far longer on the default branch, shares the corpus cache with the CI job, uploads crashing inputs and opens an issue on failure.

- `http_request_fuzz`: byte 0 seeds a segmentation pattern and the rest is one connection's byte stream, parsed once in a single feed and once in 1–16-byte segments.
  - Every accepted message must have one framing header, `Transfer-Encoding` exactly `chunked`, a body as long as its `Content-Length`, every limit respected, no control characters and lowercase names in headers, a reservation equal to the body size, and a valid route and JSON hints.
  - Both parses must accept exactly the same messages. Which error rejects a message with several defects may differ, because llhttp hands over a span only when it ends or the buffer does.
- `json_inspector_fuzz`: arbitrary bodies in the padded `BodyBuffer`; error names, hint bounds, and the same answer on reuse.

The seeded mutation test (3000 requests, gcc) stays in the doctest suite.

## Static checks

- ESLint with a **custom rule rejecting logger calls that pass secret-named properties** (`secret`, `token`, `apiKey`, `rawBody`, `payload`, …) and `no-console`.
- Prettier: `pnpm format:check` in CI, and a pre-commit hook (husky + lint-staged) that runs `prettier --write` on the staged files.
- TypeScript strict mode, `noUncheckedIndexedAccess`; typecheck covers tests.
- `pnpm audit --prod --audit-level critical` in CI.

## What is not automated

- Timing-attack resistance is established by construction (`Mac::verify_slice` / `timingSafeEqual` over fixed-length digests). It is checked statistically by the `#[ignore]` Welch t-test run by hand in release mode (t = −1.01), not as a CI gate, because timing on shared runners is too noisy.
- libFuzzer runs only in CI, because the development machine has no clang. To run it locally, use clang or the `ubuntu:24.04` container the CI job mirrors.
- Dashboard pages are verified in headless Chromium against the compose stack (login, System health with the ingress panel, no console errors, no key in the page; see `implementation-status.md`). The dashboard E2E suite renders every console and platform page server-side, but no browser drives the client components: server-action forms, the organization and environment switchers, and the chart tooltips are not exercised automatically. The 2026-09-22 control-plane pages were also checked by eye at desktop and phone widths.
- Benchmarks (`docs/performance.md`) are run by hand; they are measurements, not gates.
- Elasticsearch shipping is verified against the compose Elasticsearch; the automated suites only prove that an **unavailable** ES does not affect the application.
