# PulseHook Architecture

PulseHook is a webhook and event gateway. It receives signed webhooks, authenticates and deduplicates them, persists them encrypted, and delivers them asynchronously to downstream targets. Delivery goes through SSRF protection, retries, per-target circuit breaking and a dead-letter queue.

It is a **polyglot** system; each language owns what it is used for:

- **C++** owns the webhook socket: HTTP/1.1 framing, limits, routing and JSON validation. It uses io_uring, with epoll as the fallback.
- **Rust** owns HMAC-SHA256 and SHA-256.
- **TypeScript** (NestJS, a hand-wired worker, Next.js) owns everything that is business logic.

**Delivery semantics: at-least-once processing with idempotent ingestion and retryable delivery.** PulseHook never claims exactly-once delivery ([ADR-017](#adr-017--at-least-once-processing)).

**Control plane and data plane.** The data plane (ingress → `IngestionService` → outbox → worker) reads one compiled, cached **organization policy** per organization: access, rates, payload limit, concurrency, resource caps and feature switches ([ADR-018](#adr-018--control-plane--data-plane-boundary)). In this repository the control plane manages organizations (the tenants), projects and environments, customer API keys and the audit log, and every organization runs under the platform's configured limits. An extension can decide each organization's limits through a `LimitsProvider` and compile its own data into the same policy ([ADR-026](#adr-026--a-platform-services-seam-so-the-gateway-can-ship-without-the-commercial-layer), [ADR-027](#adr-027--extension-seams-the-gateway-knows-limits-and-facts-not-plans)).

```text
 Control plane: organizations · projects/environments · API keys · audit
   (an extension decides each organization's limits through a LimitsProvider)
        │ every change: compile policy → Redis pulsehook:policy:<org> + publish pulsehook:control
        ▼
 Data plane (ingress → IngestionService → outbox → worker) reads only the OrganizationPolicy:
   access · rates · payload limit · concurrency · resource caps · features
   and records events and delivery attempts: the facts an extension derives usage from
```

## System overview

```text
 Providers (GitHub / Stripe / Shopify / any HMAC)                   Operators (browser)
        │ POST /api/v1/webhooks/ingest/:tenantId?source=…                     │
        ▼  :8080                                                             ▼
 ┌───────────────── apps/api process ──────────────────────────────┐  ┌─ apps/dashboard ─┐
 │ C++ ingress thread(s) — packages/ingress-cpp (Node-API addon)   │  │ Next.js 15.5 BFF │
 │  io_uring (or epoll): accept / recv / send / eventfd wake       │  │ sealed cookie,   │
 │  llhttp strict framing + limits → route → content-type          │  │ server actions,  │
 │  → simdjson validate (JSON bodies) → budget-accounted body      │  │ SSE proxy        │
 │        │ ThreadSafeFunction (bounded; full → 503 in C++)        │  └────────┬─────────┘
 │        ▼                                                        │           │ :3000
 │ Node main thread — NativeIngressService → IngestionService      │◀──────────┘
 │  rate limit → lookup → verify (Rust HMAC) → idempotency (Redis) │  management API, SSE,
 │  → encrypt (AES-256-GCM) → ONE txn: event + outbox rows         │  /health /ready /metrics
 │  → fast-path enqueue (BullMQ) → server.respond(id, 202)         │  (Express, :3000)
 │        │ MPSC queue + eventfd → owning ingress thread → send    │
 └────────┼───────────────────────────────────┬────────────────────┘
          │                                   │ (rows stay `pending` if enqueue fails)
   ┌──────▼────────────┐              ┌───────▼──────────────────┐
   │ Redis             │              │ PostgreSQL (Prisma)  or  │
   │ BullMQ, idempot., │              │ MongoDB replica set      │
   │ rate limits,      │              │ (Mongoose) — exactly one │
   │ breakers, pub/sub │              │ adapter bound at startup │
   └──────▲────────────┘              └───────▲──────────────────┘
          │                                   │
 ┌────────┴──────────────────── apps/worker ──┴─────────────────────────────┐
 │ event.outbox-publish job (BullMQ scheduler, once per tick cluster-wide)   │
 │ event.delivery consumer: rate limit → circuit breaker → decrypt          │
 │ → SSRF validate + pin IP (every hop) → HTTP POST → classify → persist    │
 │ → success | reschedule with backoff | DLQ                                │
 └──────────────────────────────────────────────────────┬───────────────────┘
                                                         ▼
                                           Downstream targets (HTTPS)
```

## Event flow (Mermaid)

Both diagrams render natively on GitHub. The sequence diagram covers ingest, from the client request to the 202/4xx/5xx response. The flowchart covers one delivery attempt, from the worker picking up the job to success, backoff or dead-letter.

### Ingest: client to accepted event

```mermaid
sequenceDiagram
    autonumber
    participant C as Client / Provider
    participant Ing as C++ ingress<br/>packages/ingress-cpp
    participant Node as NativeIngressService<br/>apps/api
    participant Ingest as IngestionService<br/>apps/api
    participant Rust as Rust crypto<br/>packages/crypto-rust
    participant Redis as Redis<br/>rate limit · idempotency
    participant DB as PostgreSQL / MongoDB<br/>one txn: Event + Outbox
    participant Q as BullMQ<br/>pulsehook-delivery

    C->>Ing: POST /api/v1/webhooks/ingest/:tenantId?source=...
    activate Ing
    Ing->>Ing: llhttp strict parse + limits + smuggling checks
    Ing->>Ing: route match, simdjson validate JSON body
    Ing->>Node: ThreadSafeFunction.NonBlockingCall(Envelope)
    deactivate Ing
    Note over Ing,Node: TSFN queue full → Ing answers 503 itself, JS never runs

    activate Node
    Node->>Node: validate X-Request-Id
    Node->>Ingest: ingest({tenantId, sourceId, rawBody, headers})
    deactivate Node

    activate Ingest
    Ingest->>Redis: policy + token-bucket rate limit
    Ingest->>Ingest: source cache: active source + encrypted secret, 5 s
    opt cache miss
        Ingest->>DB: getWebhookSource + getWebhookSourceSecret
    end
    Ingest->>Rust: verifyHmacSha256Hex(secret, body, signature)
    Rust-->>Ingest: true / false — constant-time, never throws

    alt signature invalid
        Ingest-->>Node: 401 AuthenticationError
    else signature valid
        Ingest->>Redis: SET NX EX idempotencyKey
        alt duplicate key
            Ingest-->>Node: 200 duplicate — event.duplicate on SSE
        else new event
            Ingest->>Ingest: AES-256-GCM encrypt(body) + sha256(body)
            Ingest->>DB: createEventWithOutbox() — Event row +<br/>OutboxRecord per active target + UsageEvent rows
            DB-->>Ingest: eventId, outboxRecords
            Ingest->>Q: publishFastPath() → enqueueDelivery(jobId=outbox-#lt;id#gt;)
            Ingest->>DB: markPublishedAndQueued() — one txn, event only moves received → queued
            Ingest-->>Node: 202 {status: accepted, eventId}
        end
    end
    deactivate Ingest

    Node->>Ing: server.respond(requestId, response)
    activate Ing
    Ing->>C: HTTP response (202 / 401 / 429 / 5xx)
    deactivate Ing
```

### Delivery: worker to consumer

```mermaid
flowchart TD
    A["BullMQ job: event.delivery<br/>(apps/worker DeliveryProcessor)"] --> B{"Org + target<br/>rate limit / policy OK?"}
    B -- no --> B1["Defer / hold job<br/>no retry attempt consumed"]
    B -- yes --> C{"Circuit breaker<br/>permission?"}
    C -- open --> C1["Defer for openDurationMs<br/>no retry attempt consumed"]
    C -- allowed --> D["Decrypt payload + headers<br/>AES-256-GCM"]
    D -- auth-tag fail --> Z["Dead-letter immediately<br/>never retried"]
    D -- ok --> E["Mark event 'delivering'"]
    E --> F["ssrfSafeRequest POST to target<br/>validate + pin IP on every hop"]
    F --> G{"Response or error"}
    G -- 2xx --> H["classify: success"]
    G -- "408 / 429 / 5xx / timeout" --> I["classify: retryable"]
    G -- "other 4xx / ssrf_blocked" --> J["classify: permanent"]
    H --> K["storage.createDeliveryAttempt()"]
    I --> K
    J --> K
    K --> L["Circuit breaker feedback<br/>any HTTP response = healthy signal<br/>retryable failure = unhealthy"]
    H --> M["Mark event 'delivered'<br/>publish event.delivered"]
    I --> N{"Attempts remaining?"}
    N -- yes --> O["computeBackoffMs() + job.moveToDelayed()<br/>exponential + jitter"]
    N -- no --> Z
    J --> Z
    Z --> P["DeadLetterEvent row<br/>event → 'dead_lettered'<br/>replayable via management API"]
```

> **Outbound signing gap.** `buildHeaders()` (`apps/worker/src/delivery/delivery-processor.ts`) attaches `idempotency-key` and `x-pulsehook-event-*` metadata headers but computes no HMAC over the outbound body. All HMAC code in the repo verifies _inbound_ signatures only; a consumer receiving a delivery has no header to check that it genuinely came from PulseHook. Candidate for a future ADR (sign outbound deliveries with a per-target secret).

## Repository layout and ownership

| Path                     | Language | Owns                                                                                                                                                                                                                                                                                                                                               | Must not depend on         |
| ------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `packages/ingress-cpp`   | C++20    | Webhook listening socket, io_uring/epoll event loops, llhttp framing and limits, routing, content-type contract, simdjson validation, body buffer budget, Node-API binding, TypeScript wrapper                                                                                                                                                     | Any business logic         |
| `packages/crypto-rust`   | Rust     | `verifyHmacSha256` (constant time), `hashSha256`, and `signHmacSha256` for fixtures; napi-rs async on a Tokio pool                                                                                                                                                                                                                                 | —                          |
| `packages/core`          | TS       | Domain entities, the `StorageRepository` and `ControlPlaneRepository` ports, error taxonomy, retry classification and backoff math, circuit-breaker state machine; control-plane domain: the permission vocabulary and `AccessRules`, organization limits and the `LimitsProvider` port, audit actions and control events, the organization policy | Any infrastructure library |
| `packages/config`        | TS       | Typed, fail-fast environment parsing: `DATABASE_URL` scheme → driver, `INGRESS_*`                                                                                                                                                                                                                                                                  | Other workspace packages   |
| `packages/security`      | TS       | AES-256-GCM envelopes, SSRF policy, pinned-IP outbound client, provider signature verifiers (which call Rust)                                                                                                                                                                                                                                      | storage, queue             |
| `packages/storage`       | TS       | PostgreSQL (Prisma) and MongoDB (Mongoose) adapters, the adapter factory, a shared contract test suite                                                                                                                                                                                                                                             | Nest, crypto               |
| `packages/queue`         | TS       | BullMQ job contracts (`event.delivery`, `event.replay`, `event.dlq-replay`, `event.outbox-publish`) and the scheduler for the jobs an edition registers, Redis idempotency, token-bucket limiter, breaker store, outbox publisher and scheduler, realtime bus; policy cache, control bus, quota counter, concurrency limiter, session store        | Concrete storage adapters  |
| `packages/platform`      | TS       | The services every deployment needs: policy compile/cache/invalidation from a `LimitsProvider` (the configured baseline by default), the limit checks for management writes, audit; `buildPlatform`                                                                                                                                                | none                       |
| `packages/observability` | TS       | Pino logger with redaction, optional Elasticsearch stream, Prometheus metrics                                                                                                                                                                                                                                                                      | —                          |
| `packages/testing`       | TS       | Testcontainers helpers, downstream test server, end-to-end suites                                                                                                                                                                                                                                                                                  | (test-only, never shipped) |
| `apps/api`               | TS       | Native ingress bridge, ingestion pipeline (policy, rates, an edition's quotas), management API, tenancy API (projects, environments, API keys, audit log), `GET /me`, SSE, health/readiness/metrics, Swagger; an edition adds its own routes                                                                                                       | Delivery execution         |
| `apps/worker`            | TS       | `event.outbox-publish` job, delivery processor (policy hold, organization rate and concurrency, each attempt's chain and size), the jobs an edition registers, worker health server                                                                                                                                                                | HTTP ingress               |
| `apps/dashboard`         | TS       | Operator console: key sign-in, overview, tenants, a tenant's events, sources, targets and dead letters, event attempts, system health; talks to `apps/api` only, server-side                                                                                                                                                                       | DB / Redis                 |
| `bench/`                 | JS       | N-API / ingress / end-to-end gateway benchmarks (`docs/performance.md`)                                                                                                                                                                                                                                                                            | —                          |

**Tooling:**

- pnpm workspaces with Turborepo;
- TypeScript strict mode, ESLint + Prettier, Vitest;
- Rust stable with clippy (`-D warnings`);
- CMake ≥ 3.24 through cmake-js, with presets `release`, `asan-ubsan`, `tsan` and `bench`;
- gcc/clang with `-Wall -Wextra -Wpedantic -Wshadow -Werror` on our own C++. Third-party headers are SYSTEM includes.

Native dependencies are pinned by URL + SHA-256 in `packages/ingress-cpp/cmake/Dependencies.cmake`:

| Dependency | Version | Build                              |
| ---------- | ------- | ---------------------------------- |
| llhttp     | 9.4.3   | static                             |
| simdjson   | 3.13.0  | static                             |
| liburing   | 2.14    | static, built with ExternalProject |
| doctest    | 2.5.3   | tests only                         |

---

## ADR-001 — Polyglot boundary

**Decision.** Each language gets the layer it is best placed for, and the boundaries are narrow and data-only.

| Layer                                                                                                                                       | Owner                | Crosses the boundary as                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Socket I/O, HTTP/1.1 framing, limits, timeouts, routing, content-type, JSON validation, admission control (in-flight limit, memory budget)  | C++ (`ingress-cpp`)  | One plain JS object per request (strings, a `Buffer` body, a `bigint` id); `respond(id, status, headers, body)` back |
| HMAC-SHA256 verification, SHA-256                                                                                                           | Rust (`crypto-rust`) | `Buffer` in, `Promise<boolean \| Buffer>` out                                                                        |
| Tenant/source lookup, verification orchestration, idempotency, encryption, persistence, queueing, delivery, SSRF, retry/breaker, management | TypeScript           | —                                                                                                                    |

**Why not more native code?** Business logic changes often and is where most bugs live. It stays in the language with the best test and iteration story; native code is limited to the parts that are protocol- or CPU-bound and stable. Nothing native talks to Redis or the database, and neither native component holds secrets beyond the duration of one call.

**Measured reality.**

- Doing the same work as Node (JSON validation), the native ingress is about 2× faster than `node:http` + `JSON.parse` at 1 KiB, and about 6× at 256 KiB on one thread.
- Against a Node server that validates nothing, it is still about 1.5× faster at 1 KiB, but slower at 256 KiB on one thread (simdjson dominates). `INGRESS_THREADS` scales it past that.
- The Rust HMAC is _slower_ per call than `node:crypto` on this hardware, while keeping the main thread free.
- End-to-end latency is dominated by Redis and database round trips, not by parsing.

The numbers and methodology are in [`docs/performance.md`](performance.md). The brief's "ultra-low-latency" framing is treated as a hypothesis, and the measurements say where it holds and where it does not.

## ADR-002 — C++ ingress ownership

**Decision.** The C++ ingress is an **in-process Node-API addon** that owns the webhook listening socket (`INGRESS_PORT`, default 8080).

- **Threads.** It runs `INGRESS_THREADS` event-loop threads. Each thread has its own listener on the same port, using `SO_REUSEPORT`, so the kernel load-balances connections.
- **Requests into JavaScript.** Each fully framed, routed and validated request is handed to the Node main thread through one bounded `Napi::ThreadSafeFunction`, which is non-blocking. When the queue is full, C++ answers `503` itself.
- **Responses back.** They return through `server.respond(id, …)`, which first claims the request in a lock-free per-slot ledger (ADR-023: it returns `false` when the request was no longer awaited), then pushes to a mutex-protected queue and wakes the owning thread through its eventfd. That thread writes the response and continues keep-alive.
- **Management traffic stays on Express** (port 3000): the management API, SSE, `/health`, `/ready` and `/metrics`.
- **One ingest path.** In `INGRESS_MODE=native` (the default) the Express ingest controller is **not mounted at all**, so there is exactly one production ingest path. Nothing can bypass the C++ framing rules by talking to port 3000.
- **Fallback mode.** `INGRESS_MODE=node` mounts the original Express route for platforms without the addon (macOS development) and is documented as non-default.

Nothing crosses into JavaScript as a pointer. A request id is an opaque 64-bit value: `(thread << 56) | (slot << 32) | generation`. The generation changes every time a connection slot is reused, so a late or duplicate `respond()` for a closed connection cannot reach a new connection that inherited the slot. It is counted as `staleResponses` and dropped.

**Why in-process rather than a sidecar or shared memory?** The specification sketched POSIX shared-memory ring buffers between a C++ process and Node. In one process there is nothing to share: the ThreadSafeFunction queue _is_ the ring, with correct memory ordering, backpressure and lifetime handling from Node-API. It also avoids a second deployable, a second failure domain to supervise, and a cross-process protocol to version. The cost is that a crash in the addon takes down the API process. That is why the core runs under ASan/UBSan/TSan in CI, and why every C++ exception is caught before crossing the Node-API boundary.

**Lifecycle.**

- `start()` binds all listeners before any thread starts. A bind error is a synchronous JS exception, and nothing leaks.
- `close(graceMs)`, run from NestJS `beforeApplicationShutdown`, so it drains while Redis and the database are still connected:
  1. stops accepting and closes idle keep-alive connections at once;
  2. lets in-flight requests finish until the grace deadline;
  3. force-closes the rest;
  4. joins the threads on a libuv worker;
  5. releases the ThreadSafeFunction.
- A `napi_add_env_cleanup_hook` performs an ungraceful stop if the environment is torn down without `close()`, for example on `process.exit` or when a worker thread is terminated. Both cases are tested.

**Timeouts owned by C++:**

| Timeout                                  | Default | Result                             |
| ---------------------------------------- | ------- | ---------------------------------- |
| Header read (slowloris)                  | 10 s    | `408`, then close                  |
| Body read                                | 30 s    | `408`, then close                  |
| Keep-alive idle                          | 5 s     | close                              |
| Application response (JS never answered) | 30 s    | `503 UPSTREAM_TIMEOUT`, then close |

## ADR-003 — io_uring integration

**Decision.** A small proactor interface (`EventLoop`: accept, recv, send, cancel, wake, run_once) has two implementations, so the HTTP protocol driver (`IngressServer`) is written once.

- **`IoUringLoop`** (liburing 2.14, statically linked):
  - Accept is a single-shot `IORING_OP_ACCEPT`, re-armed after each completion.
  - recv and send are one SQE each.
  - Wake-ups are an eventfd read SQE, re-armed after each wake.
  - Close is `io_uring_prep_cancel_fd(fd, IORING_ASYNC_CANCEL_ALL)`. Cancelled operations still complete (`-ECANCELED`), and a connection is freed only after its last completion, so no completion can touch freed memory.
  - Each SQE's user_data is a heap `Op{kind, token, fd}` that is freed exactly once, when its CQE arrives.
  - The loop waits with `io_uring_submit_and_wait_timeout`. Deadlines come from a userspace `TimerHeap` with lazy invalidation, shared with epoll, so timeout behaviour is identical on both backends.
- **`EpollLoop`** is the fallback: level-triggered epoll that performs a submitted recv/send when the fd becomes ready, and reports it through the same completion callbacks.

**Backend selection.** `INGRESS_IO_BACKEND=auto|io_uring|epoll`.

- `auto` probes `io_uring_queue_init` at start. On `EPERM` (Docker's default seccomp profile) or `ENOSYS` (old kernels) it falls back to epoll and records the reason (`ioUringErrno` in the start result, a log line, `pulsehook_ingress_backend_info{backend}`).
- `io_uring` fails startup instead of falling back.

**Why single-shot accept and no registered buffers / multishot recv?** Webhook traffic is thousands of requests per second on long-lived keep-alive connections, not millions of short ones. Multishot accept/recv and provided buffer rings add lifetime rules (buffer-group exhaustion, `IORING_CQE_F_MORE` bookkeeping) that are hard to make memory-safe, and the benchmark shows no bottleneck there: io_uring and epoll are within noise of each other at 1 KiB. The simpler form was chosen and the measurement is recorded.

**Security trade-off.** io_uring has been a significant source of kernel vulnerabilities, and Docker's default seccomp profile blocks it for that reason. The compose file applies a custom profile to the **api container only**: `docker/seccomp-io-uring.json`, which is moby v27.3.1's default profile plus `io_uring_setup`, `io_uring_enter` and `io_uring_register`. `API_SECCOMP_PROFILE=builtin` keeps Docker's default and runs on epoll. That is the recommended setting for hardened deployments, and the performance cost measured here is small. See `docs/security.md`.

## ADR-004 — simdjson boundary

**Decision.** simdjson is used **only** to validate a complete, HTTP-framed request body and to extract two top-level hints (`id`, `type`, strings of at most 256 bytes). It is never used to parse HTTP or to find message boundaries, and it never sees raw socket bytes.

**Content-type contract** (enforced in C++, before JavaScript):

| `Content-Type` (parameters ignored)      | Handling                                                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `application/json`, `application/*+json` | Validated by simdjson's **DOM** parser. Invalid JSON gets `400 MALFORMED_BODY` and never reaches JS. |
| `application/x-www-form-urlencoded`      | Forwarded as opaque bytes (GitHub's form mode)                                                       |
| anything else, or missing                | `415 UNSUPPORTED_MEDIA_TYPE`                                                                         |

**Why the DOM parser?** The On-Demand API is lazy: it would accept a document whose tail is malformed if nobody reads that far. The DOM parser validates the entire document. One parser per ingress thread is preallocated for `MAX_PAYLOAD_BYTES`, so parsing never allocates.

**Raw bytes are what gets verified.** The signature is computed over exactly the bytes received (de-chunked, never re-serialized). The JSON layer only answers "is this valid JSON?" and supplies hints; the TypeScript verifiers still parse the provider-specific fields themselves. Nothing parses and re-serializes the payload.

**Cost.** simdjson runs at about 400 MiB/s on the benchmark machine (AVX2 kernel, CPU capped at 1.6 GHz), so a 256 KiB body costs about 0.65 ms of ingress-thread time. That is the dominant per-request cost for large bodies; see `docs/performance.md`.

## ADR-005 — Memory ownership / zero-copy boundary

The specification's claims are "zero-copy", "no V8 allocations" and "gigabytes per second". This is what actually happens to the bytes of one request:

| #   | Copy                                                               | Where                                                                                   | Avoidable?                                                                                                                                                                   |
| --- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Kernel → per-connection 16 KiB receive buffer                      | `recv` (io_uring SQE or syscall)                                                        | Only with zero-copy RX, which needs NIC support; out of scope                                                                                                                |
| 2   | Receive buffer → per-request body buffer                           | `HttpParser::append_body` (one `memcpy`; de-chunking happens in this copy)              | No: the body must be contiguous, padded for simdjson and independent of connection-buffer reuse. It is allocated once at the declared `Content-Length`, without zero-filling |
| 3   | Body buffer → JavaScript                                           | `napi_create_external_buffer` (**`external`** mode) or `Buffer::Copy` (**`copy`** mode) | `external` mode is zero-copy                                                                                                                                                 |
| 4   | JS `Buffer` → Rust HMAC                                            | napi-rs borrows the Buffer (`napi_get_buffer_info` + a reference)                       | Zero-copy                                                                                                                                                                    |
| —   | Method, target, header names/values, tenant/source ids, JSON hints | Copied into V8 strings                                                                  | No, and "no V8 allocations" is **false**: each request allocates a handful of small V8 strings and one object                                                                |

**Ownership rules.**

- A body buffer has exactly one owner at a time:
  - the parser while it is being read;
  - the `DispatchedRequest` while it is queued;
  - then either V8 (external mode, freed by the Buffer finalizer) or the envelope (copy mode, freed right after the copy).
- **Every body byte is reserved in a process-wide `BufferBudget`** (`INGRESS_BUFFER_BUDGET_BYTES`, default 64 MiB) _before_ it is read:
  - at the declared `Content-Length`, or per chunk for chunked bodies;
  - an exhausted budget answers `503` before the body is read;
  - the reservation is released by whoever frees the bytes: the finalizer, the copy path, an inline error response, a timeout or a closed connection.
  - Tests assert the budget returns to exactly zero on every path.

**Why the budget matters.** External buffers are released only when V8's garbage collector runs. A burst of large requests could therefore hold memory long after they were answered. The budget turns that into bounded backpressure (503) instead of unbounded growth.

**Default: `copy`** (`INGRESS_BODY_MODE=copy`). Both modes were benchmarked (`docs/performance.md` §3), and the benchmark decided it:

- **No speed difference.** There was no consistent throughput or latency difference between the modes at 1 KiB–256 KiB. The per-request Buffer object dominates, not the `memcpy`.
- **External mode holds memory until GC.** At the end of 5-second runs, the budget still held **0.7 MB (1 KiB bodies), 10 MB (16 KiB) and 27 MB (256 KiB)** of already-answered bodies, out of 64 MiB. They waited for V8's collector. V8 does not see the size of an external allocation, so it is not prompted to collect sooner. A sustained burst of large webhooks would reach the budget and answer 503 while memory was only waiting for garbage collection.
- **Copy mode releases the reservation at handoff.** The bytes then live in a V8-accounted Buffer that the collector schedules for normally. The budget returned to exactly 0 after every copy-mode run.

`external` remains available for experiments, with the same budget protection.

## ADR-006 — Rust crypto boundary

**Decision.** `packages/crypto-rust` exposes a deliberately narrow surface:

- `verifyHmacSha256(secret, payload, signature)`. It **never throws**: a wrong length, empty or malformed signature returns `false`. The comparison is constant-time via `Mac::verify_slice` (`subtle`); no `==` or `memcmp` touches a signature.
- `hashSha256(payload)`.
- `signHmacSha256`, for test fixtures and operator tooling; the gateway itself only verifies.

The TypeScript wrappers `verifyHmacSha256Hex` / `verifyHmacSha256Base64` reject non-canonical encodings (not exactly 64 hex characters; not a canonical 32-byte base64 value) before calling Rust.

**Event-loop isolation.** Every export is a `#[napi] async fn` on napi-rs's Tokio runtime. The hashing runs on a Tokio worker, never on the JS thread; a test keeps timers firing during a large hash. Inputs are _borrowed_ JS Buffers, not copied (verified in napi-rs's generated code); callers must not mutate a Buffer while a call is pending.

**Constant time, verified empirically.** An `#[ignore]` dudect-style test (`cargo test --release -- --ignored constant_time`) times correct versus first-byte-wrong signatures and runs Welch's t-test. The measured result was t = −1.01, well below the |t| > 4.5 leakage threshold. It is not a CI gate, because timing tests on shared runners are noisy.

**Measured cost** (`docs/performance.md`):

- Per call, the async Rust path is slower than synchronous `node:crypto`. In the recorded run, p50 was 68 µs versus 21 µs at 1 KiB, and 2.8 ms versus 1.3 ms at 256 KiB.
- The fixed part is the Tokio hop.
- The per-byte part is the `sha2` crate's portable implementation versus OpenSSL's AVX2-optimised SHA-256 on this CPU, which has no SHA-NI.

What the Rust path buys is that the Node thread stays free: `node:crypto` blocks the event loop for about 1.3 ms per 256 KiB. It also gives the memory-safety and constant-time properties above. The boundary is kept, and the cost is documented rather than hidden.

## ADR-007 — Repository abstraction

**Decision.** Business code depends on one abstract class, `StorageRepository` (`packages/core/src/storage-repository.ts`), which is also the Nest DI token. No service imports Prisma, generated Prisma types, Mongoose models or connections.

**Why.** It keeps the domain testable and database-agnostic. It also confines each driver's quirks to one adapter file each: Prisma error codes `P2002`/`P2025`, Mongo's `11000` duplicate key, JSON column typing. Adapters map native rows to domain objects with explicit mapper functions. Both map "not found on update" to the domain `NotFoundError`.

**Enforcement:**

- A shared behavioural contract suite (`packages/storage/src/contract/storage-contract.ts`, 30 tests) runs unchanged against both adapters on real containers.
- A NestJS-level test (`apps/api/src/infrastructure/storage-binding.integration.test.ts`) boots the compiled API against PostgreSQL and against MongoDB. It asserts that `app.get(StorageRepository)` is the matching adapter, and that an unknown scheme fails startup.

## ADR-008 — Dual database architecture

**Decision.** PostgreSQL and MongoDB are served by **two independent adapters**.

- `PostgresStorageRepository` uses a Prisma client generated from `prisma/postgres/schema.prisma` (PostgreSQL only).
- `MongoStorageRepository` uses Mongoose with explicit schemas and indexes.
- `createStorageRepository({ url, driver })` binds exactly one at startup. The driver comes from the `DATABASE_URL` scheme: `postgresql://`/`postgres://` → PostgreSQL, `mongodb://`/`mongodb+srv://` → MongoDB. Any other scheme fails configuration.

**Why not one Prisma schema for both?** A Prisma schema has one `datasource` provider, fixed at generate time. The two connectors also differ in transactions, relations, JSON handling and migrations (Prisma Migrate does not support MongoDB). Two adapters behind one port is the honest design.

**Guarantee differences (stated, not hidden):**

|                           | PostgreSQL                                    | MongoDB                                                                                                                                                                 |
| ------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Event + outbox atomicity  | single-node ACID transaction                  | multi-document transaction; **requires a replica set** (`connect()` rejects a standalone `mongod` with `ConfigurationError` instead of silently writing non-atomically) |
| Idempotency backstop      | unique index `(tenant_id, idempotency_key)`   | unique index `{tenantId, idempotencyKey}` created in `connect()` before first write                                                                                     |
| Schema management         | Prisma Migrate (`prisma/postgres/migrations`) | indexes/collections created idempotently on `connect()`                                                                                                                 |
| Cascades on target delete | FK `ON DELETE CASCADE`                        | explicit deletes in the same transaction                                                                                                                                |
| IDs                       | cuid                                          | ObjectId hex strings (time-ordered, so `createdAt, _id` pagination tie-breaks are stable)                                                                               |

Both adapters paginate with opaque cursors over `(createdAt desc, id desc)`, never with offsets.

## ADR-009 — Durable event publication

**Problem.** "Commit to the DB, then enqueue to BullMQ" leaves a window. The process can crash, or Redis can fail, after the commit and before the enqueue. The event would be stored but never delivered.

**Decision.** A transactional outbox with two publishers and idempotent enqueue:

1. **One transaction.** The event and **one outbox row per active target** are written in one transaction (`createEventWithOutbox`). Each row stores its `origin`: `ingest`, `replay` or `dlq-replay`.
2. **Fast path.** Right after commit, the API publishes those rows (`OutboxPublisher.publishFastPath`), then marks them `published` and the event `queued` in **one transaction** (`markPublishedAndQueued`, ADR-025). If the enqueue fails, the row simply stays `pending`.
3. **Recovery path: the `event.outbox-publish` job.**
   - Every worker upserts the same BullMQ **job scheduler** (`outbox-publish`, every `OUTBOX_POLL_INTERVAL_MS`) on the `pulsehook-maintenance` queue.
   - BullMQ produces **one job per tick for the whole cluster**, however many workers run, so N replicas do not scan the outbox N times. There is no leader election to get wrong: upserting a scheduler is idempotent.
   - The job drains `pending` rows in batches.
   - A worker also triggers one run at startup, so it does not wait a full interval after a restart.
   - This replaces the earlier per-process `setInterval` poller.
4. **Idempotent enqueue.** The BullMQ job id is deterministic (`outbox-<outboxRecordId>`), so the fast path and any number of recovery runs racing on the same row produce one job. Marking a row published is idempotent.
5. **Poison rows.** A row whose event no longer exists is marked `failed`. An enqueue failure never marks a row failed.

**Correction found during testing.** The origin used to be passed by the caller, and recovered rows were published as `ingest`. The MongoDB end-to-end suite exposed a real race: recovery could publish a fresh _replay_ row before the API's fast path did, recording the replay with `isReplay: false`. Storing the origin **on the outbox row** makes both publishers enqueue identically.

**Tested.** End to end on both databases: an event and its outbox rows are written directly, simulating "API crashed right after commit". The outbox-publish job delivers it and marks the row `published`.

**Hardened 2026-09-23 (audit finding).** Point 3's "one job per tick" guarantee holds in steady state, but a batch that takes longer than `OUTBOX_POLL_INTERVAL_MS` lets two ticks' jobs run concurrently on different worker replicas, both reading `fetchPendingOutboxBatch`'s bare `SELECT ... WHERE status = 'pending'` before either enqueues. Point 4's idempotent jobId normally absorbs that, but not if the first replica's delivery job completes and is removed (`removeOnComplete`) before the second replica's `add()` runs — then the jobId is free again and a second, real delivery job is created. `fetchPendingOutboxBatch` now atomically claims the rows it returns (`FOR UPDATE SKIP LOCKED` on Postgres, per-document `findOneAndUpdate` on Mongo) instead of a bare read, so a second poller never sees a row a first poller already has in flight. A claim is released explicitly on enqueue failure (`releaseOutboxClaim`, so the row is retried on the next poll rather than waiting out the timeout) and expires on its own after 60s if the claimant crashed, so a dead worker can't strand a row.

## ADR-010 — Redis idempotency semantics

**Decision.** Ingestion acquires `SET pulsehook:idempotency:{tenantId}:{sha256(key)} <value> NX EX <ttl>` before persisting (`packages/queue/src/idempotency-store.ts`).

- **Key derivation**, in priority order:
  1. an explicit `Idempotency-Key` header (≤ 256 characters);
  2. the provider's event id (GitHub delivery id, Stripe `id`, Shopify webhook id);
  3. the SHA-256 of the raw body.

  The key is namespaced by webhook source. The body-hash fallback means byte-identical deliveries from a provider without event ids count as one event within the TTL. This is a documented trade-off.

- **Atomicity.** `SET NX` is one Redis command; concurrent duplicates race inside Redis and exactly one wins. This is tested with 50 concurrent requests, and end to end with 10 concurrent HTTP duplicates.
- **Response contract.** The first request gets `202 {status:"accepted", eventId}`. A duplicate gets `200 {status:"duplicate", eventId}`, so providers stop retrying.
- **Durable backstop.** If the Redis key expired or was evicted, the database unique index rejects the duplicate, and the API reports it as a duplicate.
- **Failure modes.**
  - If Redis is unreachable, the acquire fails with `InfrastructureError` → **503**, and the provider retries later. Deduplication is never silently skipped.
  - If persistence fails after the key was acquired, the key is released so the provider's retry is not wrongly rejected.
- **Verification happens first**, so unsigned requests cannot burn idempotency keys.

This prevents duplicate _ingestion_ within the TTL. It is not end-to-end exactly-once (ADR-017).

## ADR-011 — SSRF defense

Every outbound delivery goes through `ssrfSafeRequest` (`packages/security/src/outbound-client.ts`) → `validateDestination` (`ssrf.ts`), on **every hop**:

1. **Parse and normalize** the URL. Only `https:` is allowed. `http:` is allowed only with `DELIVERY_ALLOW_HTTP`, which config rejects under `NODE_ENV=production`. IPv6 literals are un-bracketed and checked as IPs, without DNS.
2. **Check addresses.** IP literals are checked directly. Hostnames are resolved with `dns.lookup(all, verbatim)`, which honours `/etc/hosts` the way the socket would.
3. **Fail closed** across **every** resolved address: one blocked A/AAAA answer rejects the host.
4. **Blocklist** (`cidr.ts`):
   - IPv4: `0.0.0.0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16, 198.18/15, 224/4, 240/4`;
   - IPv6: `::/128, ::1/128, fc00::/7, fe80::/10, ff00::/8, ::ffff:0:0/96, 64:ff9b::/96`.

   IPv4-mapped addresses (dotted and hex forms) and NAT64-embedded IPv4 are unwrapped and checked as IPv4.

5. **Hard block.** Cloud metadata addresses (`169.254.169.254`, `fd00:ec2::254`, `100.100.100.200`) and all link-local ranges are never reachable, even under an allowlist or `DELIVERY_ALLOW_PRIVATE_NETWORK`.
6. **Response cap.** Response bodies are capped at `DELIVERY_MAX_RESPONSE_BYTES`.

**Internal consumers.** The original specification names internal microservices as a primary consumer, while also requiring private ranges to be blocked. The resolution is **default-deny plus an operator-controlled CIDR allowlist** (`DELIVERY_PRIVATE_NETWORK_ALLOWLIST`). It is process configuration, not tenant-controlled, and metadata stays blocked regardless.

**DNS errors.** A resolver failure raises `DnsResolutionError`, which is _retryable_, not the permanent `SsrfBlockedError`; otherwise a DNS blip would dead-letter events.

## ADR-012 — DNS rebinding defense

**Problem.** A hostname that resolves to a public IP at validation time and a private IP at connect time (TTL 0) defeats "validate, then fetch".

**Decision.**

- **Pin the validated addresses.** The connection is pinned to the addresses that were validated, with a custom undici `connect` function that dials those IPs directly. There is **no second DNS lookup** between "checked" and "connected". Validation is all-or-nothing (one blocked address rejects the hostname), so every address in the set is safe to dial: the connector tries the first, and moves to the next when an attempt fails or after 250 ms, in the RFC 8305 ("Happy Eyeballs") manner, with at most four candidates. The first to connect wins and the rest are destroyed. A dead address (an unreachable IPv6 path, one node of a round-robin) costs a fraction of a second instead of the whole connect timeout, and the connector can never dial an address outside the validated set. TLS SNI and certificate verification still use the original hostname, never an IP (per RFC 6066).
- **Redirects are never followed by the HTTP client** (`maxRedirections: 0`). Each `Location` is resolved against the current URL and goes through the full validation and pinning again, up to `DELIVERY_MAX_REDIRECTS`. A blocked redirect hop is tagged `stage: "redirect"` in `pulsehook_ssrf_blocked_total`.
- **Validation happens at delivery time.** Configuration-time validation of target URLs (no credentials, http(s) only) is advisory, because DNS can change later. The circuit breaker never bypasses the check.

**Tested.** Unit tests assert that the pinned address is the validated one, that a mixed public/private DNS answer (the rebinding shape) fails closed, and, for the staggered fallback, that the connector dials only the given addresses, alternates families, starts the next attempt on failure or after the delay, destroys the losers, reports the last error only when all fail, and honours the connect timeout and the candidate limit; a real-socket test falls back from a refused address to a working one. Outbound-client tests make real loopback connections through the pinned `connect` function. The end-to-end suite and `scripts/verify-stack.mjs` include a redirect to a private IP.

## ADR-013 — AES-256-GCM envelope and key rotation

Webhook payloads, source signing secrets and target custom headers are stored only as envelopes (`packages/security/src/encryption.ts`):

```json
{
  "version": 1,
  "algorithm": "AES-256-GCM",
  "keyId": "key-20260918",
  "iv": "<96-bit random, base64>",
  "ciphertext": "<base64>",
  "authTag": "<128-bit, base64>"
}
```

- **Nonce:** a fresh 96-bit IV from `crypto.randomBytes` for every encryption. There is no deterministic or counter IV.
- **Integrity:** the GCM tag is verified on decrypt. Any change to ciphertext, IV or tag throws `PayloadDecryptionError`. The worker then dead-letters the delivery (`permanent_failure:payload_integrity`) and **never sends** the payload. This is tested end to end by flipping one stored byte.
- **Rotation:**
  - New writes use `ENCRYPTION_KEY_ID_CURRENT`/`ENCRYPTION_KEY_CURRENT`.
  - Decryption uses the record's own `keyId`, looked up in the current key plus `ENCRYPTION_KEYS_JSON`.
  - To rotate, add a new current key, move the old one into the historical map, and restart. Old rows stay readable.
- **Key management.** Keys come from the environment, which a secret manager or KMS populates in production. They are validated to be 32 bytes at startup and never logged. Storage adapters persist envelopes only; they never see plaintext.
- **Why Node's `crypto`, not Rust?** AES-GCM runs in Node's OpenSSL, which uses AES-NI and is already constant-time. The Rust boundary is kept to HMAC/SHA-256 (ADR-006), so key material is never handed to a second native runtime.

## ADR-014 — Retry semantics

- **Who reschedules.** Delivery retries are rescheduled by the worker itself (`job.moveToDelayed` + `DelayedError`), so each target's own retry policy applies.
- **Backoff.** `computeBackoffMs`: `min(maxDelay, base·2^(n-1)) + random(0, delay·jitter)`.
- **Free waits.** Waits caused by an open circuit or the delivery rate limit do not consume retry budget.
- **Classification** lives in one place (`core/retry-policy.ts`, `worker/delivery/failure-classifier.ts`):
  - **Retryable:** 408, 429, 5xx, connect/request timeouts, connection reset/refused, DNS failures, unknown errors.
  - **Permanent:** other 4xx, SSRF blocks, malformed destinations, payload-integrity failures.
- **Dead-letter reasons.** Exhausted retries are dead-lettered as `retries_exhausted`, and permanent failures as `permanent_failure:<category>`.
- **Metric.** Every non-success attempt increments `pulsehook_delivery_failures_total{category}`.
- **Processing failures.** BullMQ's own `attempts` cover only _processing_ failures, such as the database going down mid-job. A job that exhausts them, or stalls more than `maxStalledCount` times, is dead-lettered as `processing_error`.

## ADR-015 — Circuit breaker

- **Per target** (`core/circuit-breaker-policy.ts`): a pure state machine with states `closed → open → half_open → closed|open`. It includes recovery from a half-open probe that was lost to a worker crash.
- **Authoritative across workers.** `RedisCircuitBreakerStore` does compare-and-swap on a version field in a Lua script. It is tested with 10 concurrent workers: exactly one half-open probe is granted.
- **What counts.** Retryable failures count against a target. Any non-retryable HTTP response counts as "the target is up".
- **Open circuit.** The delivery is rescheduled for when the breaker may half-open, without consuming retry budget.
- **Metrics.** Transitions increment `pulsehook_circuit_breaker_open_total`, and state is exposed in the management API and dashboard.
- **Limits.** The breaker never bypasses SSRF validation or rate limits.

## ADR-016 — SSE vs WebSockets

**Decision: Server-Sent Events.** Dashboard updates only flow server → browser. SSE works over plain HTTP through proxies, reconnects automatically, and needs no extra protocol or library.

- **Fan-out.** The API and workers publish small notifications (ids and outcomes, never payloads) to the Redis pub/sub channel `pulsehook:realtime`. Each API process holds one subscriber connection and fans out in memory, filtered by the subscriber's tenant scope.
- **Authentication.** `EventSource` cannot send an `Authorization` header, and an API key in a URL would leak into access logs.
  - A caller authenticated by bearer key exchanges it (`POST /api/v1/stream/ticket`) for a **random, single-use ticket**.
  - The ticket is stored hashed in Redis with a 60 s TTL and consumed atomically with `GETDEL`.
- **Dashboard.** The browser connects to the dashboard's own `/api/stream` route. That route obtains the ticket server-side and pipes the stream through, so the browser never sees a key or a ticket.

## ADR-017 — At-least-once processing

PulseHook guarantees that an accepted event is **delivered at least once** to each active target, or dead-lettered with its history. It does **not** guarantee exactly-once. Duplicates can arise when:

- a worker crashes after the downstream received the request but before the attempt was recorded (the job's lock expires and it is retried);
- a request times out on our side after the downstream processed it;
- an outbox row is re-published after BullMQ's retention removed the original job id;
- an operator replays an event.

What PulseHook _does_ guarantee:

- idempotent **ingestion** (ADR-010);
- one job per outbox row while the job exists (ADR-009);
- a stable **`Idempotency-Key: <eventId>`** header, plus `X-PulseHook-Event-Id`, on every delivery including replays, so consumers can deduplicate.

## ADR-018 — Control plane / data plane boundary

**Context.** PulseHook has a multi-tenant control plane: organizations, projects, API keys, audit, and whatever an extension adds. That logic changes rarely and may call slow or external systems. The webhook path (C++ ingress → `IngestionService` → outbox → worker delivery) is latency-sensitive and must keep working when those systems are slow or down.

**Decision.** Split the system into two planes that meet at one compiled artifact, the **organization policy**.

- **Control plane**: organizations, projects and environments, API keys, audit, and an extension's own resources.
- **Data plane** (unchanged components): ingress, ingestion, outbox, delivery. It reads **only** the compiled `OrganizationPolicy`:
  - access decisions for ingest and delivery, with a reason;
  - payload limit, ingest rate, delivery rate, delivery concurrency;
  - resource caps and feature switches, which the management API checks through the same policy;
  - an `expiresAt`, and an extension's own data, which the gateway carries untouched ([ADR-027](#adr-027--extension-seams-the-gateway-knows-limits-and-facts-not-plans)).
- **No external call on the hot path.** Ingestion and delivery never call an extension's external systems; they see their effects only through the policy.

**How the policy is compiled and served** (`PolicyService` + `packages/queue/src/policy-cache.ts`):

1. An in-process map, lifetime `POLICY_CACHE_TTL_SECONDS` (default 30 s). The normal hot-path cost is one `Map` lookup.
2. Redis `pulsehook:policy:<org>`, shared by every process, with a TTL no longer than the policy's `expiresAt` (≤ `POLICY_MAX_TTL_SECONDS`, and earlier when the limits provider says its limits change by themselves).
3. The compiler: the organization's status from the database, and its limits from a `LimitsProvider`. The open build's provider returns the configured baseline (`RATE_LIMIT_*`, `MAX_PAYLOAD_BYTES`, no caps, every feature on).

**Invalidation.**

- Every control-plane write that can change a policy calls `invalidate(org)`. That bumps `pulsehook:policy-gen:<org>`, deletes the shared copy, drops the local copy and publishes on `pulsehook:control` (the ControlBus). Every API and worker process evicts its own copy when the message arrives.
- A load that started before an invalidation never writes its stale result back. The Redis write is a Lua compare-and-set on the generation, and the local write checks a local generation.
- A change to limits shared by many organizations calls `invalidateAll()`. That bumps a global epoch `pulsehook:policy-epoch`, which every shared entry records and every read compares, and broadcasts `organizationId: "*"` so each process clears its map. There is no key scan.
- Pub/sub is fire-and-forget: a process that misses a message keeps its copy for at most `POLICY_CACHE_TTL_SECONDS`.
- If Redis is down, lookups fall back to the compiler (the database), never to a failure.

**Where the data plane applies it.**

- **Ingestion**, in this order:
  1. access (suspended → 403 `ORGANIZATION_SUSPENDED`, deleted → 404, or a block the limits provider decided, with its own code and status);
  2. the organization's ingest rate (429 + `Retry-After`);
  3. the payload limit (413);
  4. an extension's quota pre-check, if it has a quota gate;
  5. source lookup, signature, idempotency;
  6. the quota reservation;
  7. **one transaction**: event + outbox rows. Nothing on this path writes usage.

  A duplicate or a failure releases the reservation.

- **Delivery** (worker), per job:
  - if the policy says `delivery.allowed = false` (suspended or deleted organization), the job is **held**: re-checked every `DELIVERY_POLICY_RECHECK_MS`, and dead-lettered as `delivery_blocked:<reason>` after `DELIVERY_POLICY_MAX_HOLD_MS`;
  - otherwise the organization's delivery rate and concurrency (Redis lease set `pulsehook:concurrency:delivery:<org>`) apply, then the target's own rate and breaker as before.

**Control → data events** (`pulsehook:control`, identifiers only). Consumers only evict caches, so the set is open ([ADR-027](#adr-027--extension-seams-the-gateway-knows-limits-and-facts-not-plans)): the gateway publishes its own (`ControlEventName` in `@pulsehook/core`), and an extension publishes its own names the same way.

- `policy.invalidated`;
- `organization.suspended`, `organization.reactivated`, `organization.deleted`;
- `target.updated`, `source.updated`, `source.revoked`, `api_key.revoked`.

**Background jobs.** An edition can add scheduled jobs on queue `pulsehook-control-plane`, driven by BullMQ job schedulers so each tick runs once cluster-wide. The gateway itself adds none.

**Consequences.**

- A limit or suspension change reaches every process on its next request, normally within one pub/sub round trip, and at worst within `POLICY_CACHE_TTL_SECONDS`.
- An outage of an extension's external systems cannot slow or fail webhook ingestion.
- The policy is a versioned JSON document (`version: 2`), so the compiler and its readers can change independently; a cached policy of another version is recompiled.

## ADR-019 — Identity, RBAC and platform administration

**Context.** Until now every caller was an operator holding `ADMIN_API_KEY` or a scoped key from `API_KEYS_JSON`. A SaaS needs customer users who belong to several organizations with different roles, customer API keys for automation, and a staff boundary that no customer can cross.

**Decision.**

- **Organization = tenant.** The existing `tenants` table is the organization (new `slug`, `status` ACTIVE/SUSPENDED/DELETED, `statusReason`). Every existing tenant-scoped resource stays scoped by `tenantId`.
- **Three principal kinds**, one `Principal` union resolved by the global guard:
  - **operator**: the existing environment keys, unchanged;
  - **user**: provided by an extension, which authenticates `phs_…` session tokens (`SESSION_AUTHENTICATOR`); the open build refuses them;
  - **api_key**: customer keys `phk_<12-char prefix>_<secret>`, stored as SHA-256 only, with scopes, an optional project binding, an expiry, revocation and `lastUsedAt`.
- **One permission vocabulary.** `packages/core/src/control-plane/permissions.ts` lists the gateway's permissions, the API-key scopes and the operator roles' grants. An edition declares its own permissions (`Edition.permissions`, `ExtensionPermission`): which operator roles hold each one, whether platform administrators hold it for support (read permissions only), whether an API key may carry it, and whether it stays allowed while the organization is suspended. `AccessRules` combines both and refuses a declaration that redeclares a gateway permission. Members' roles and what they grant belong to the edition (`MembershipDirectory.accessOf`). Application code asks for a permission and never compares role names.
- **One enforcement point.** `AuthorizationService.require(principal, organizationId, permission)`:
  - **404** if the principal has no access to the organization (existence is not revealed);
  - **403** if it has access but lacks the permission;
  - **403 `ORGANIZATION_SUSPENDED`** for any mutation on a suspended organization, except the permissions an edition declares allowed while suspended.

  Resource routes (`/sources/:id`, `/events/:id`, …) resolve the owning organization from the resource itself.

- **Client-supplied organization ids are never trusted.** The organization comes from the URL and is checked against the principal's memberships; body fields cannot move a resource to another organization.
- **Rules no permission can express**, enforced in code:
  - an API key can never hold more than its creator, never carry a permission that isn't an API-key scope, and never manage keys or read payloads;
  - project-bound keys only see their project.
- **Where users come from (ADR-027).** This repository authenticates operator keys and customer API keys. The `user` principal, its sessions, its memberships and its roles come from an extension: `AuthorizationService` asks a `MembershipDirectory` (`MEMBERSHIP_DIRECTORY`) for a user's access to an organization, and the open build has none.

**Consequences.**

- Adding a gateway permission or scope is a change to the vocabulary, covered by its unit tests; an extension's are its own declarations.
- Tenant isolation is verified end to end: another organization's member gets 404 on every resource; API keys never cross organizations; a webhook for one organization's source addressed to another is rejected.
- Operator keys keep working for existing automation, and are auditable as `operator` actors.

## ADR-020 — Plans and entitlements as data

This decision covers how the commercial layer decides an organization's limits, which is not part of this repository. The gateway only enforces the limits it is given ([ADR-027](#adr-027--extension-seams-the-gateway-knows-limits-and-facts-not-plans)): resource caps (`targets.max`, `sources.max`, `projects.max`, `environments.max`) return 402 `LIMIT_EXCEEDED`, a feature switched off (`replay.enabled`) returns 402 `FEATURE_NOT_AVAILABLE`, both counted by `pulsehook_limit_rejections_total{limit}`.

## ADR-021 — An extension's decision

This decision concerns an extension and is not part of this repository.

## ADR-022 — Facts for usage, and the quota port

The gateway writes no usage. It records facts: each stored event (with its payload size) and each delivery attempt (with its delivery chain, `outboxRecordId`, and request size, `requestBytes`), readable in creation order through `listEventFacts` and `listAttemptFacts` ([ADR-027](#adr-027--extension-seams-the-gateway-knows-limits-and-facts-not-plans)). What an extension derives from them is its own. Ingestion asks the optional `QuotaGate` port about the next webhook; without an extension there is none, and every organization runs under the platform's configured limits.

## ADR-023 — A lock-free ledger so respond() can say whether an answer was still wanted

**Context.** The Node main thread answers a webhook with `server.respond(id, …)`, but every `Connection` belongs to its ingress thread, which mutates it without locks. So `respond()` could not tell whether the request was still awaited: it always returned `true`, a late answer (after the application timeout, or after the connection closed) was dropped later by the ingress thread and only counted, and the `stale: true` field in the API's request log never fired. A second, independent problem was hiding behind it: reading a `Connection` from another thread is a data race, and `slots_` grows on the ingress thread, so even indexing it is one.

**Decision.** Keep the connection private to its thread and give `respond()` a small, separate, lock-free ledger.

- Each ingress thread owns a fixed array of `std::atomic<uint64_t>`, one per possible connection slot (`max_connections`, fixed at construction, so other threads may index it). An entry holds the id of the request currently awaiting the application, or 0.
- The ingress thread **publishes** the id (release store) before it hands the request to JavaScript, and **clears** it (compare-and-swap from that id to 0) whenever the request ends: answered, application timeout, connection closed or force-closed, dispatch refused.
- `respond()` **claims** the id with a compare-and-swap from the id to 0. If it wins, the response is queued and the call returns `true`. If it loses (never issued, already answered, timed out, closed, or the slot now belongs to a newer request with a different generation), the call returns `false` and increments `staleResponses`.
- The JavaScript-facing contract changes from "always true" to: **`true` means accepted, `false` means the request was no longer awaited**. The API's existing `stale: true` log field now works without any change on the TypeScript side.

**Why not the alternatives.** A mutex around the connection table would contend with the hot path of every request on that thread. A second asynchronous completion channel back to JavaScript would double the native-to-JS crossings and change when `finish()` may log. The ledger costs one release store per request on the ingress thread and one compare-and-swap per response on the Node thread: no lock, no allocation, no extra crossing.

**Consequences.**

- A request answered by `respond()` (`true`) can still lose to a timeout or close in the short window before the ingress thread writes it; the ingress thread's own check remains authoritative and counts that case as stale too. `true` is therefore "accepted", not "delivered to the client".
- A client that disconnects while its request is awaited is not noticed until the response or the timeout (the ingress thread does not watch the socket then), so `respond()` still returns `true` for it. That is unchanged behaviour, now stated.
- Verified under ASan+UBSan and **TSan** on epoll and io_uring, with new tests for unknown ids, a repeated answer, a timed-out request, a force-closed connection and a reused slot (a late answer for the old request must not answer the new one).

## ADR-024 — Keep-alive connections for deliveries, without weakening SSRF pinning

**Context.** Every delivery used to open a new TCP (and TLS) connection and close it afterwards, and so did every redirect hop. That was deliberate caution: the SSRF defense (ADR-011, ADR-012) validates and pins the destination address per request, and connection reuse could, done carelessly, let a socket outlive the check that justified it. The 2026-09-23 audit therefore left reuse open until profiling showed it mattered. It does: see the numbers below.

**Decision.** Reuse connections through a small, bounded pool that cannot weaken the pinning.

- **Validation stays per request.** Each request still resolves the hostname and validates every answer against the policy _first_. Only then is the pool asked for a connection, so a blocked address, or a redirect target that policy rejects, never reaches the pool or the network.
- **A pool is keyed by `(origin, validated address, connect timeout)`.** Its connector can dial only that address. A socket therefore exists only to an address that was validated for that origin. If DNS answers differently later, the key differs and a new pool with a fresh connection is used; the old pool simply idles out.
- **Bounded.** At most `DELIVERY_POOL_MAX_ORIGINS` (256) pools, `DELIVERY_POOL_CONNECTIONS` (4) sockets each, least-recently-used eviction, and a pool idle for 30 s is closed. Idle sockets are kept 4 s (undici also honours a shorter `Keep-Alive` hint from the server).
- **Scope.** Deliveries only (the worker). Stripe and identity-provider calls keep one connection per request. `DELIVERY_KEEP_ALIVE=false` restores the old behaviour everywhere.
- Implemented in `packages/security/src/outbound-pool.ts` and used through an optional `pool` on `ssrfSafeRequest`.

**Evidence** (`bench/outbound-keepalive.mjs`, Node 22, i5-8250U at 1.6 GHz, loopback, 300 requests, TLS with a throwaway certificate; the client and server share the CPU, so read the ratios):

| Scenario          | Fresh connection per request | Pooled               | Speed-up |
| ----------------- | ---------------------------- | -------------------- | -------- |
| HTTP, serial      | 1,099 req/s, mean 0.91 ms    | 3,134 req/s, 0.32 ms | 2.9×     |
| HTTP, 8 in flight | 1,294 req/s, mean 6.15 ms    | 4,019 req/s, 1.97 ms | 3.1×     |
| TLS, serial       | 287 req/s, mean 3.49 ms      | 3,095 req/s, 0.32 ms | 10.8×    |
| TLS, 8 in flight  | 300 req/s, mean 26.5 ms      | 4,084 req/s, 1.94 ms | 13.6×    |

A TLS handshake per delivery was the ceiling: about 300 deliveries per second per worker process however many jobs were queued, and 26 ms of queueing at modest concurrency. 40 sequential requests used 1 connection with one connection per pool, and 2 with four.

**Consequences.**

- **A reused socket can be closed by the server between two deliveries.** undici does not retry a POST on a dead socket, so that delivery fails as a network error and is retried by the normal backoff (one attempt of the budget). The 4 s idle limit sits under the common server timeouts (Node's is 5 s) to keep that rare; it cannot be eliminated for a non-idempotent request.
- Certificate verification is unchanged: it is per TLS session against the original hostname, and a pooled session is only ever reused for the same origin.
- Nothing about tenants is shared: a pool is per destination, requests carry their own headers, and there is no response caching.

## ADR-025 — Cached source lookups and single-commit settlement on the ingest path

**Context.** Two costs on the ingest path were called out in Performance section 4 ("what would move end-to-end latency"): every webhook read its source and encrypted secret from the database (about 5 ms of a ~29 ms ingest), and after enqueueing it made two more commits, one to mark the outbox row published and one to mark the event `queued`. The second was also unconditional, so a worker that had already moved the event to `delivering` or `delivered` could be overwritten back to `queued`.

**Decision 1: a short in-process cache of source lookups** (`SourceLookupCache`, `SOURCE_CACHE_TTL_MS`, default 5 s, 0 disables; at most `SOURCE_CACHE_MAX_ENTRIES`).

- It holds the source row and its **still-encrypted** secret envelope. No plaintext secret is ever cached; decryption and the HMAC check still run per request.
- **Only active sources are cached**, and the tenant check runs on a cached entry exactly as on a fresh one. Unknown or inactive sources are never cached, so a flood of bad ids cannot fill it and a deactivation cannot be masked by a stale "not found".
- **Invalidation is layered.** Editing or revoking a source evicts it from this process **synchronously**, before the response, so the next webhook on the same process sees it (read-your-writes; an end-to-end test revokes a cached source and expects the very next webhook to be refused). The change is also published on the control bus (`source.updated`, ADR-018), and every other API process evicts that organization's entries; any control event for an organization evicts its sources, which is safe because sources are edited rarely. The TTL is the backstop for a pub/sub message that was lost: **a revoked source can be accepted for at most `SOURCE_CACHE_TTL_MS` after a lost message**. Set it to 0 where that window is unacceptable.
- The organization's status, limits and quota are unaffected: they come from the compiled policy, which is checked before the source lookup and has its own invalidation.
- Observable as `pulsehook_source_cache_total{result="hit"|"miss"}`.

**Decision 2: settle the fast path in one transaction** (`StorageRepository.markPublishedAndQueued`, `OutboxPublisher.publishFastPath`). After the delivery jobs are enqueued, the outbox rows are marked `published` and the event `received` to `queued` in a single commit, and the status change is **conditional** (`WHERE status = 'received'`), so it can never take an event back from a state a worker has already set. If some row failed to enqueue, the event is left `received` and that row stays `pending` for the recovery job; if the settling write itself fails, the jobs already exist and the recovery poll re-enqueues them as a no-op (deterministic job id), exactly as before. The recovery path (`publishPendingBatch`) is unchanged.

**Consequences.**

- One fewer database commit per webhook, and a status race closed.
- A small, configurable staleness window for source edits across processes, in exchange for removing a database round trip. It is not extended to anything security-critical beyond source revocation, and tenant suspension and quota still apply immediately through the policy.
- Measured on a second compose project built from the branch (Performance section 7): the `lookup` stage falls from 10.4 ms to 0.28 ms under saturation, closed-loop throughput rises about 9% (159 to 174 req/s), and the unloaded p50 improves by about 1.5 ms (within run-to-run noise). The database-bound `persist` and `enqueue` stages now dominate.

## ADR-026 — A platform-services seam so the gateway can ship without the commercial layer

**Context.** The gateway is open source. Anything built on top of it is an extension that lives in its own repository and starts the same binaries. Before this decision the gateway imported that layer directly, so it could not be built without it.

**Decision.** The gateway depends on the platform layer only through the ports in `@pulsehook/core` (`control-plane/platform-services.ts`), grouped as `PlatformServices`:

| Port              | Used for                             | Methods                              |
| ----------------- | ------------------------------------ | ------------------------------------ |
| `PolicyGate`      | the compiled per-organization policy | `get`, `invalidate`                  |
| `EntitlementGate` | feature switches and resource caps   | `assertFeature`, `assertWithinLimit` |
| `QuotaGate`       | a quota on ingest (nullable)         | `precheck`, `reserve`, `release`     |
| `AuditSink`       | audit trail                          | `record`                             |

- `@pulsehook/platform` implements them for the open build (`buildPlatform`): the audit service, the policy compiled from the limits provider, and the limits gate; there is no quota gate.
- An edition plugs in through the binaries: `createApiApp(config, { edition })`, `new WorkerRuntime(config, { edition })`, `runApi(edition)` and `runWorker(edition)`. An API edition adds controllers, providers, permissions, raw-body routes and a seed step; a worker edition adds scheduled jobs (`EditionJobScheduler`, `createEditionJobWorker`) and its own connections (`start`, `close`). Its settings, its metrics (registered into the gateway's registry), its storage and its migrations are its own.
- **The open build** is the gateway, operator keys and `phk_` API keys, tenants with their projects, environments, API keys and audit log, and the configured limits. A `phs_` session token is refused.
- The dashboard in this repository is the operator console: it signs in with an operator key or a customer API key. `GET /me` describes operators and API keys; an edition describes the principals it adds (`PRINCIPAL_PROFILE`).
- `scripts/verify-stack.mjs` runs an extension's own checks with `VERIFY_EXTENSION`.

**Consequences.**

- An extension's packages are not dependencies of this repository, so the gateway cannot import them.
- The seam is deliberately small. Anything the gateway needs from the platform layer must be added to a port here first.

## ADR-027 — Extension seams: the gateway knows limits and facts, not plans

**Context.** The gateway enforces limits and records facts. Where an organization's limits come from, and what is done with the facts, is for an extension to decide. [ADR-026](#adr-026--a-platform-services-seam-so-the-gateway-can-ship-without-the-commercial-layer) separated the code; this decision keeps the open build's vocabulary, ports and storage to what the gateway itself needs.

**Decision.** The open build defines only what the gateway enforces or emits, and an extension supplies the rest through ports:

- **Limits** come from a provider port; the open default is the configured baseline. The compiled policy keeps its shape and cache.
- **Vocabularies are open.** Control events, audit actions and entitlement keys are string namespaces. The open build names only its own; an extension adds its own through the same sinks, and consumers only use them to evict caches or to store a string.
- **Usage is derived from facts.** The gateway keeps its metrics and its records of events and delivery attempts. An extension that meters reads those records through a read-only, cursor-based port.
- **Extension storage is the extension's own**, on either database driver, and refers to an organization by id. It needs no foreign key to the gateway because **an organization is never hard-deleted**: deletion is the status `deleted`, after which the organization is gone for everyone but a platform administrator on every surface (`AuthorizationService.access` refuses it, `visibleOrganizationIds` leaves it out of listings, `/me` and stream tickets), and the compiled policy blocks its webhooks.
- **Least-privileged connections.** The gateway's processes need only to read and write the rows of the gateway's tables; they never run DDL or read a migration history. A deployment can therefore run them as a role limited to that, and an extension's own tables can sit where that role cannot read them. The end-to-end harness takes the role from the editions' `migrate` step (`runtimeDatabaseUrl`), and the sample extension's test asserts the gateway runs on it.

**Status.** Done:

- the control-event and audit-action vocabularies are open (`ControlEventName`, `AuditAction` in `@pulsehook/core` list only what the gateway emits);
- limits come from a `LimitsProvider` (`limits.ts`): it returns an `OrganizationLimits` (payload size, rates, concurrency, resource caps, feature switches, an optional ingest block with the response the sender gets, when the limits change by themselves, and the provider's own data). The policy compiler adds the organization's status. The open build's `BaselineLimitsProvider` returns the configured limits, and the management API's `EntitlementGate` reads caps and switches from the same compiled policy (`PolicyLimitsGate`).
- the gateway writes no usage: it records facts (events, and delivery attempts with their chain and request size) that `listEventFacts` and `listAttemptFacts` return in `(createdAt, id)` order up to an `until`; the quota port (`QuotaGate`) asks only about the next webhook (`precheck(policy)`, `reserve(policy)`), and the policy no longer carries a usage period.

- the control-plane port (`ControlPlaneRepository`) keeps organizations, projects and environments, API keys and the audit log; user roles come through `MembershipDirectory`, and a worker edition can open and close its own connections (`start`, `close`). An extension keeps its own records in its own storage, referring to an organization by id.
- the gateway's Prisma history is one initial migration that creates only the gateway's tables. An extension keeps its tables in its own PostgreSQL schema with its own migration history, applied after the gateway's (the end-to-end harness takes it as the editions' `migrate` step), and its own MongoDB collections.
- permissions are open: the gateway lists its own, and an edition declares its own (`Edition.permissions`) and grants its members' roles (`MembershipDirectory.accessOf`). `scripts/check-open-words.mjs` fails CI when the public tree names commercial terms, including caps named after plans, in any spelling: a refused cap is `LIMIT_EXCEEDED` (402), counted by `pulsehook_limit_rejections_total{limit}`. ESLint refuses an import of an extension's package scope, so the dependency points one way.
- an API edition's `seed` finishes before its `buildPlatform` runs (the platform is built from the seeded storage bundle), so what `seed` opens is ready when the platform is built; the sample extension's test asserts the order.
- every package has an `exports` map. The libraries export their root only, `@pulsehook/testing` adds `./e2e` (the stack harness), and the API and the worker export one entry each, `@pulsehook/api/extension` and `@pulsehook/worker/extension`, which list what an edition may use. Anything else is internal: TypeScript (`node16` resolution) and Node both refuse a deep import, which a unit test checks.
- a test-only extension (`packages/testing/src/e2e/sample-extension.ts`) implements every seam above with no product behind it, and `extension.e2e.test.ts` runs it against the real stack, so a seam that stops working fails the open repository's own tests.

The remaining steps are tracked in the project backlog.

## Other design points

- **Rate limiting.**
  - An atomic token bucket in Lua, using Redis server `TIME`, so there is no client clock skew.
  - Scopes: `ingest:{tenantId}` (the organization's ingest rate, or the platform setting when it has none), `delivery-org:{tenantId}` (the organization's delivery rate), `delivery:{targetId}`, `admin:{principal}`, `auth:{ip|email}` (sign-in/sign-up throttle).
  - If Redis is unavailable the limiter **fails open** and reports `degraded`. The same outage already fails ingestion closed through idempotency, so failing closed here adds nothing.
- **Errors, one format.**
  - A typed taxonomy (`core/errors.ts`) is mapped to HTTP by one function, `toHttpResponse` (`apps/api/src/common/http/http-error-mapping.ts`). Both the Express exception filter and the native-ingress bridge use it.
  - C++ answers its own rejections (400/404/405/408/413/414/415/431/503/505) in the same `{"error":{"code","message"}}` shape.
  - 5xx responses never include internal messages or stack traces.
- **Per-stage latency.** `pulsehook_ingestion_stage_duration_seconds{stage}` (lookup, verify, idempotency, encrypt, persist, enqueue) makes the end-to-end budget visible in production, not only in benchmarks.
- **Optional Elasticsearch shipping.** An asynchronous bulk stream alongside stdout, behind `ResilientStream`. It never propagates failures, caps buffered bytes, and recreates the client after an outage.

## Deviations from the specification (summary)

| Specification / brief                            | Implemented                                                                                                                                | Reason                                                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| C++ ↔ Node over POSIX shared-memory ring buffers | In-process Node-API addon; ThreadSafeFunction queue (in) + mutex queue and eventfd (out)                                                   | Same process: no memory to share. Node-API provides ordering, backpressure and lifetime (ADR-002). |
| "Zero-copy", "no V8 allocations"                 | The body is zero-copy into JS (external Buffer). Headers and metadata are copied into V8 strings. One body `memcpy` in C++.                | Stated exactly in ADR-005. "No V8 allocations" is not achievable with a JS consumer.               |
| "Gigabytes per second" / ultra-low latency       | Measured: llhttp framing 3–8 GiB/s, simdjson ~400 MiB/s, loopback ingress ~10.5k req/s per thread at 1 KiB; end-to-end dominated by the DB | Reported as measured in `docs/performance.md`.                                                     |
| Next.js 14 dashboard                             | **Next.js 15.5** (React 19)                                                                                                                | Next 14 has a critical unauthenticated RCE (GHSA-2xp9-vwfh-vxw4) with no 14.x fix.                 |
| Express ingest route                             | Not mounted when `INGRESS_MODE=native` (default); kept for `INGRESS_MODE=node`                                                             | One production ingest path (ADR-002).                                                              |
| Any content type accepted                        | JSON / `+json` validated, form-encoded opaque, everything else `415`                                                                       | Brief §8 content-type contract (ADR-004).                                                          |
| Periodic outbox poller                           | BullMQ job `event.outbox-publish` via a job scheduler                                                                                      | One run per tick cluster-wide (ADR-009).                                                           |
| Block all private ranges                         | Default-deny **plus operator CIDR allowlist**; metadata and link-local always blocked                                                      | Internal microservices are a primary consumer (ADR-011).                                           |
| Rust crypto "faster"                             | Rust crypto kept, measured **slower** per call than OpenSSL but off the main thread                                                        | ADR-006; numbers in `docs/performance.md`.                                                         |
| Worker as a Nest app (earlier plan)              | Explicit composition root                                                                                                                  | No HTTP surface; clearer wiring and testability.                                                   |
| SaaS directive: a new "organizations" entity     | The existing `tenants` table/collection is the organization (plus slug and status); every resource keeps its `tenantId` scope              | No data migration of scoped resources; tenant isolation code is unchanged (ADR-019).               |
