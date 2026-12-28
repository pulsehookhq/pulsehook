# PulseHook — Architecture and Execution Flow

> Code-verified reference for the event lifecycle (ingest → queue → deliver → audit → DLQ) and for the Docker build and runtime topology.
> All `path:line` citations were checked against the tree at commit `8866dfe` (`main`). Line numbers drift; the class and method names are the stable anchors.
> Delivery semantics are **at-least-once** (ADR-017). Nothing here claims exactly-once.

## 0. Reading guide — where the code differs from the brief

This document traces what the code does, not what the request assumed. Six points matter:

| Assumption                         | Reality in the code                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/events`                  | There is no such route. Webhooks enter at **`POST /api/v1/webhooks/ingest/:tenantId?source=<sourceId>`**. In the default `INGRESS_MODE=native` it is served by the C++ addon on **port 8080**, not by a Nest controller. `/api/v1/events/*` exists only as management routes (`GET`, and `POST …/replay`).                                                          |
| Controller / Resolver              | No GraphQL. Native mode: `NativeIngressService` (`apps/api/src/ingress/native-ingress.service.ts`). `INGRESS_MODE=node`: `IngestionController` (`apps/api/src/ingestion/ingestion.controller.ts`). Both call the same `IngestionService.ingest`.                                                                                                                    |
| DTO validation for the ingest call | The ingest body is an opaque, signed byte string, so there is **no DTO**. Validation is the C++ route/content-type/JSON contract plus signature verification. `ValidationPipe` (`whitelist` + `forbidNonWhitelisted`) applies to the management DTOs only.                                                                                                          |
| Outbound HMAC-SHA256 signature     | **PulseHook does not sign outbound deliveries.** HMAC-SHA256 is used on the _inbound_ side (source signatures, `verifyHmacSha256Hex`). Outbound requests carry identification and idempotency headers (§1.6) and the tenant's own encrypted custom headers. `sign_hmac_sha256` in Rust exists for fixtures and tooling only (`packages/crypto-rust/src/lib.rs:70`). |
| Axios / fetch, "Consumer A / B"    | The outbound client is **undici** (`request`, `Agent`) wrapped by `ssrfSafeRequest`. There are no named consumers. Any `DeliveryTarget` row is a consumer. The compose `echo` service is the only demo consumer.                                                                                                                                                    |
| Separate DLQ queue                 | The DLQ is the `dead_letter_events` table, not a second BullMQ queue.                                                                                                                                                                                                                                                                                               |

## 1. End-to-end lifecycle

### 1.1 Component map

| Component               | Code                                                                                                                                                  | Role                                                                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C++ ingress (port 8080) | `packages/ingress-cpp/src/core/*` (pure C++), `src/addon/addon.cpp` (Node-API), `src/index.ts` (TS wrapper)                                           | io_uring or epoll, llhttp strict parsing, limits, routing, content-type contract, simdjson validation, bounded ThreadSafeFunction to the Node main thread |
| API process             | `apps/api` (NestJS, port 3000)                                                                                                                        | `NativeIngressService` → `IngestionService`; management API, SSE, `/health`, `/ready`, `/metrics`                                                         |
| Rust crypto             | `packages/crypto-rust/src/lib.rs`                                                                                                                     | `verify_hmac_sha256` (line 57), `hash_sha256` (line 63), async on the libuv threadpool                                                                    |
| Storage port            | `packages/core/src/storage-repository.ts`; PostgreSQL adapter `packages/storage/src/postgres/postgres-storage-repository.ts`; Mongo adapter beside it | The only place Prisma or Mongoose is imported                                                                                                             |
| Queue                   | `packages/queue/src/{delivery-queue,jobs,outbox-publisher}.ts`                                                                                        | BullMQ producer, worker factory, transactional-outbox publisher                                                                                           |
| Worker process          | `apps/worker/src/{main,runtime}.ts`, `delivery/delivery-processor.ts`, `outbox/outbox-publish-job.ts`                                                 | BullMQ consumers; delivery, retries, DLQ                                                                                                                  |
| Outbound security       | `packages/security/src/{ssrf,outbound-client,outbound-pool,response-capture,cidr}.ts`                                                                 | SSRF validation, IP pinning, undici client, response capture                                                                                              |

### 1.2 Sequence diagram

The diagram covers the happy path plus the branches that matter (duplicate, retry, DLQ). Every message maps to a numbered step in §1.3 to §1.9.

```mermaid
sequenceDiagram
    autonumber
    participant C as Webhook producer
    participant IN as C++ ingress (server.cpp, router.cpp)
    participant NI as NativeIngressService
    participant IS as IngestionService
    participant RX as Rust crypto (napi-rs)
    participant R as Redis
    participant DB as Storage (PostgreSQL)
    participant OP as OutboxPublisher
    participant Q as BullMQ pulsehook-delivery
    participant W as Worker DeliveryProcessor
    participant SG as ssrfSafeRequest (undici)
    participant T as Consumer (DeliveryTarget)

    C->>IN: POST /api/v1/webhooks/ingest/:tenantId?source=id
    Note over IN: match_route, classify_media_type (415), max_inflight (503), simdjson inspect (400)
    IN->>NI: ThreadSafeFunction, handle(request) line 225
    NI->>IS: dispatch line 246, ingest(IngestRequest) line 101
    IS->>R: policy.get(tenantId) line 106, rateLimiter.consume("ingest") line 384
    IS->>DB: getWebhookSource, getWebhookSourceSecret (cache miss) lines 132-138
    IS->>RX: verifiers.verify, verifyHmacSha256Hex (constant time)
    IS->>R: idempotency.acquire (SET NX EX) line 180
    alt duplicate
        IS-->>NI: status duplicate, HTTP 200
    end
    IS->>RX: hashSha256Hex(rawBody), encryption.encrypt (AES-256-GCM)
    IS->>DB: createEventWithOutbox, ONE transaction: event, outbox rows
    IS->>OP: publishFastPath(eventId, outboxRecords) line 300
    OP->>Q: queue.add(jobName, data, jobId outbox-id) delivery-queue.ts line 199
    OP->>DB: markPublishedAndQueued, ONE transaction
    IS-->>NI: status accepted, queuedDeliveries
    NI-->>C: HTTP 202 via server.respond(id, ...) line 289

    Note over OP,DB: Recovery path, worker job event.outbox-publish every OUTBOX_POLL_INTERVAL_MS. publishPendingBatch re-enqueues rows still pending (same jobId, so a no-op if already queued)

    Q->>W: Worker(concurrency) calls process(job, token) line 105
    W->>DB: getEvent, getDeliveryTarget
    W->>R: policy, org rate, target rate, concurrency lease, circuit breaker
    W->>W: encryption.decrypt payload, buildHeaders line 568
    W->>SG: send(destinationUrl, method POST, headers, body, timeouts) line 307
    SG->>SG: validateDestination, DNS resolve, block private and metadata IPs, pin addresses
    SG->>T: undiciRequest via pinned connector, maxRedirections 0
    T-->>SG: status, headers, body (capped at maxResponseBytes)
    SG-->>W: OutboundResponse
    W->>W: classifyResponse or classifyError, latencyMs
    W->>DB: createDeliveryAttempt (with its chain and request size) line 376
    W->>R: circuit breaker recordSuccess or recordFailure
    alt 2xx
        W->>DB: updateEventStatus delivered
        W-->>Q: return delivered, job completes
    else retryable and attempt below maxAttempts
        W->>Q: job.updateData(attempt+1), job.moveToDelayed(now+backoff), throw DelayedError
    else exhausted or permanent
        W->>DB: createDeadLetterEvent, updateEventStatus dead_lettered
        W-->>Q: return dead_lettered
    end
```

### 1.3 Client ingestion

**Transport and framing (C++, `packages/ingress-cpp/src/core/`)**

1. The addon owns port 8080. `NativeIngressService.onApplicationBootstrap` (`native-ingress.service.ts:80`) builds `new NativeIngressServer(options, request => this.handle(request))` (`:89-113`) and calls `server.start()` (`:115`). Options come from `config.ingress` (zod schema in `packages/config/src/schema.ts`; `INGRESS_MODE`, `INGRESS_PORT`, `INGRESS_IO_BACKEND`, `INGRESS_THREADS`, `INGRESS_BODY_MODE`).
2. `router.cpp` `match_route` (`:47`) accepts only `POST /api/v1/webhooks/ingest/<tenant>` where `<tenant>` is `[A-Za-z0-9_-]{1,128}` (`is_valid_id`, `:20`; `kMaxIdLength`, `:9`). It extracts `?source=` via `source_from_query` (`:13`). A repeated or invalid `source` yields an empty id. Wrong method gives `405`, and an unknown path gives `404`. `GET /healthz` is answered in C++.
3. `server.cpp` enforces, in order:
   - content-type contract: `classify_media_type` (`json_inspector.cpp:46`) accepts only `application/json`, `application/*+json` or `application/x-www-form-urlencoded`; otherwise `415 UNSUPPORTED_MEDIA_TYPE` (`server.cpp:455-462`);
   - shutdown and back-pressure: `503 SHUTTING_DOWN` or `503 OVERLOADED` when `inflight >= max_inflight` (`:464-475`);
   - JSON bodies are validated by simdjson (`inspector_.inspect`, `:479`); a failure gives `400 MALFORMED_BODY` (`:483`).
   - Limits (`limits.hpp`): 8 KiB request line, 16 KiB headers, 64 headers, 1 MiB body, 100 requests per connection, header timeout 10 s, body timeout 30 s, keep-alive idle 5 s, response timeout 30 s, 2048 connections, 1024 in flight, 64 MiB buffer budget.
4. `TsfnSink::dispatch` (`addon.cpp:159`) copies the request into a bounded `TypedThreadSafeFunction` (`RequestTsfn::New`, `:358`; `NonBlockingCall`, `:165`) and stamps `dispatchedAtNs` (`:164`). `toIngressRequest` (`packages/ingress-cpp/src/index.ts:136`) converts it to `IngressRequest { tenantId, sourceId, headers, body, dispatchedAtNs, … }`.

**Node main thread**

5. `NativeIngressService.handle` (`:225`) accepts an inbound `X-Request-Id` only if it matches `SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/` (`:11`), otherwise it mints `randomUUID()`. `dispatch` (`:246`) calls `IngestionService.ingest` and `finish` (`:273`) answers through `server.respond(request.id, {status, headers, body})` (`:289`). `202` for `accepted`, `200` for `duplicate` and `ignored`. Errors map through `toHttpResponse` (`apps/api/src/common/http/http-error-mapping.ts`), the same mapper the Express filter uses. `finish` is guarded by a `WeakSet` so a request is answered exactly once (`:60`, `:281-287`).

**`IngestionService.ingest` (`apps/api/src/ingestion/ingestion.service.ts:101-321`)**, each stage timed by `stage()` (`:352`):

| #   | Lines        | Step                                                                                                                                                                                                                                                                                                                                                                                                                                              | Failure → HTTP                                            |
| --- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 1   | 106-108      | `controlPlane.policy.get(tenantId)` (in-memory cached policy, ADR-018)                                                                                                                                                                                                                                                                                                                                                                            | unknown or deleted org → `NotFoundError` 404              |
| 2   | 110, 363-376 | `enforceAccess`: suspended, paused, past-due                                                                                                                                                                                                                                                                                                                                                                                                      | `AccessBlockedError`                                      |
| 3   | 111, 379-393 | `enforceRateLimit` → `RedisRateLimiter.consume("ingest", tenantId, bucket)` (Lua token bucket, `packages/queue/src/rate-limiter.ts:79`). Bucket = the policy's `ingestRate` else `RATE_LIMIT_INGEST_*` (100 burst, 50/s). Fails **open** with `degraded: true` on a Redis error.                                                                                                                                                                  | `RateLimitError` 429 + `Retry-After`                      |
| 4   | 113-115      | the policy's `payloadMaxBytes`                                                                                                                                                                                                                                                                                                                                                                                                                    | `PayloadTooLargeError` 413                                |
| 5   | 117          | `quota.precheck`                                                                                                                                                                                                                                                                                                                                                                                                                                  | quota error                                               |
| 6   | 119-121      | `source` query parameter required                                                                                                                                                                                                                                                                                                                                                                                                                 | `ValidationError` 400                                     |
| 7   | 126-147      | source and secret lookup via `SourceLookupCache` (`source-cache.ts`, TTL `SOURCE_CACHE_TTL_MS`, default 5000), else `storage.getWebhookSource` + `getWebhookSourceSecret`                                                                                                                                                                                                                                                                         | `NotFoundError` 404 (unknown, inactive or foreign tenant) |
| 8   | 151-167      | decrypt the source secret (`EnvelopeEncryptionService.decrypt`, `encryption.ts:81`), `WebhookVerifierRegistry.verify` (`signature/verifier-registry.ts:29`), zero the secret buffer. Providers: `GitHubVerifier`, `StripeVerifier`, `ShopifyVerifier`, `GenericHmacVerifier` (`X-PulseHook-Signature: sha256=<hex>`; `generic-hmac-verifier.ts:21-37`). All end in Rust `verifyHmacSha256Hex` (`Mac::verify_slice`, constant time, never throws). | `AuthenticationError` 401                                 |
| 9   | 171-175      | `allowedEventTypes` filter                                                                                                                                                                                                                                                                                                                                                                                                                        | returns `{status:"ignored"}` (200)                        |
| 10  | 177, 331-349 | `deriveIdempotencyKey`: `Idempotency-Key` header (≤ 256 chars) → provider event id → SHA-256 of body, namespaced by source id                                                                                                                                                                                                                                                                                                                     | `ValidationError`                                         |
| 11  | 180-200      | `IdempotencyStore.acquire(tenantId, key, ttl)` (Redis `SET NX EX`, `idempotency-store.ts:40`; TTL `IDEMPOTENCY_TTL_SECONDS`, default 86 400)                                                                                                                                                                                                                                                                                                      | duplicate → `{status:"duplicate", eventId}` (200)         |
| 12  | 202-211      | `quota.reserve`; on failure `idempotency.release` so a later retry is not blocked                                                                                                                                                                                                                                                                                                                                                                 | quota error                                               |
| 13  | 216-219      | `encryption.encrypt(rawBody)` (AES-256-GCM envelope, `encryption.ts:61`) and `hashSha256Hex` (Rust)                                                                                                                                                                                                                                                                                                                                               | —                                                         |
| 14  | 221-250      | `storage.createEventWithOutbox` (§1.4)                                                                                                                                                                                                                                                                                                                                                                                                            | see compensation below                                    |
| 15  | 300          | `outbox.publishFastPath` (§1.4)                                                                                                                                                                                                                                                                                                                                                                                                                   | swallowed; rows stay `pending`                            |
| 16  | 311-320      | `realtime.publish({type:"event.received"})`, return `{status:"accepted", eventId, queuedDeliveries}`                                                                                                                                                                                                                                                                                                                                              | —                                                         |

Compensation: if persistence fails (`:251-279`), the idempotency key and the quota hold are released with `Promise.allSettled`, and the error is rethrown (domain errors as-is, others wrapped in `InfrastructureError`). If Redis lost the key but the database unique index `(tenantId, idempotencyKey)` catches the duplicate, `createEventWithOutbox` returns `null` and the service reports `duplicate` (`:281-293`), the durable backstop for ADR-010.

**Express fallback (`INGRESS_MODE=node`).** `IngestionController` (`ingestion.controller.ts:9-62`) is mounted only in this mode (`app.module.ts:52`). `@Public() @Post("ingest/:tenantId") @HttpCode(202)`, with `@Query("source")`, a raw `Buffer` body from `express.raw` (`bootstrap.ts:57-59`, `bodyParser:false` at `:31`), then the same `IngestionService.ingest`.

### 1.4 Queue handoff (transactional outbox → BullMQ)

**Persist.** `PostgresStorageRepository.createEventWithOutbox` (`postgres-storage-repository.ts:571`) runs one `prisma.$transaction` that:

- inserts the `Event` row (`payloadCiphertext` is the AES-GCM envelope JSON; `payloadMetadata = {contentType, sizeBytes, headerNames}`, `status = received`; `:578-593`);
- selects the tenant's **active targets in the event's environment** (`:597-600`);
- writes one `OutboxRecord` per target with `origin = ingest`, `status = pending`, via a single `createMany` plus `findMany` (`:605-619`);
- writes no usage: the stored event is a fact an extension meters from (`listEventFacts`, ADR-027).

A unique-constraint violation returns `null` (`:644-646`). MongoDB has the same contract (replica set required).

**Enqueue (fast path).** `OutboxPublisher.publishFastPath` (`packages/queue/src/outbox-publisher.ts:57`) calls `enqueueOne` (`:111`) for each record, sequentially, then `storage.markPublishedAndQueued(eventId, ids, allEnqueued)` (`:70`; `postgres-storage-repository.ts:762`) flips the rows to `published` and the event `received → queued` in one transaction (ADR-025). Wiring: `InfrastructureModule` builds `new DeliveryQueue(redis, config.retry)` (`infrastructure.module.ts:164`) and the `OUTBOX_PUBLISHER` provider (`:167`).

**Producer call.** `DeliveryQueue.enqueueDelivery` (`packages/queue/src/delivery-queue.ts:198`):

```ts
this.queue.add(jobNameForOrigin(data.origin), data, { jobId: deliveryJobId(data.outboxRecordId) });
```

| Item                      | Value                                                                                                                                               | Source                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Queue                     | `pulsehook-delivery` (`QUEUE_NAME`)                                                                                                                 | `jobs.ts:250`                                           |
| Job name                  | `event.delivery` (ingest), `event.replay`, `event.dlq-replay`                                                                                       | `jobs.ts:255-260`, `jobNameForOrigin` `:295`            |
| Job id                    | `outbox-<outboxRecordId>`, deterministic so a re-publish is a no-op (BullMQ rejects `:` in ids)                                                     | `deliveryJobId`, `jobs.ts:313`                          |
| Payload `DeliveryJobData` | `{ eventId, targetId, outboxRecordId, origin, attempt?, heldSince? }`. **IDs only**: no plaintext payload, secret or header ever sits in Redis.     | `jobs.ts:273-293`                                       |
| Default job options       | `attempts = RETRY_MAX_ATTEMPTS` (8), `backoff: {type:"custom"}`, `removeOnComplete {age 1 d, count 10 000}`, `removeOnFail {age 7 d, count 50 000}` | `delivery-queue.ts:170-180`, `DEFAULT_RETENTION` `:163` |

**Recovery path.** The worker's `OutboxPublishJob` (`apps/worker/src/outbox/outbox-publish-job.ts:77`) registers the `event.outbox-publish` job scheduler (`OutboxPublishScheduler.ensure`, `:97`) on the separate `pulsehook-maintenance` queue (`jobs.ts:253`) so delivery concurrency never starves it. Every `OUTBOX_POLL_INTERVAL_MS` (2000) it runs `runOnce` (`:132`, at most 20 batches of `OUTBOX_BATCH_SIZE` = 50), which calls `OutboxPublisher.publishPendingBatch` (`outbox-publisher.ts:85`). That calls `storage.fetchPendingOutboxBatch` (`postgres-storage-repository.ts:719`, an atomic `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)` claim, stale after `OUTBOX_CLAIM_TIMEOUT_MS`), then `publishOne` (`:133`). It closes the "committed but never enqueued" window and turns a fast-path failure into a retry, not a lost event.

**Replay.** `ManagementService.replayEvent` (`apps/api/src/management/management.service.ts:445`), reached from `POST /api/v1/events/:eventId/replay` (`management.controllers.ts:264`) and `POST /api/v1/dlq/:deadLetterId/replay` (`:290` → `replayDeadLetter`, `management.service.ts:510`), checks the `replay.enabled` entitlement, writes an audit record, creates a **new** outbox row (`createReplayOutboxRecord`, `:481`; new job id, new delivery chain) and calls `outbox.publishRecords` (`:504`).

### 1.5 Worker consumption

- Entry point `apps/worker/src/main.ts:4-41`: `loadConfig()` (exit 78 on invalid config), `new WorkerRuntime(config)`, `SIGTERM`/`SIGINT` → `runtime.stop()`.
- `WorkerRuntime` (`runtime.ts:49`) is a hand-wired composition root. Four Redis connections (`:95-107`): command, BullMQ producer, BullMQ consumer, pub/sub subscriber.
- `WorkerRuntime.start` (`:180`) calls `createDeliveryWorker((job, token) => this.processor.process(job, token), {...})` (`:186-192`). `createDeliveryWorker` (`delivery-queue.ts:220`) builds `new Worker(QUEUE_NAME, processor, opts)` with:

| Setting                    | Value                                                                                                                                                                                                                                        |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `concurrency`              | `WORKER_CONCURRENCY` (default 10; compose passes 10)                                                                                                                                                                                         |
| `lockDuration`             | `DELIVERY_TOTAL_TIMEOUT_MS + 30 000` = 45 000 ms by default (`runtime.ts:150`). It must outlive the slowest attempt, or BullMQ would treat a live delivery as stalled; the request deadline bounds the attempt, every redirect hop included. |
| `maxStalledCount`          | 2 (a job whose worker died is re-queued; after 2 stalls it fails)                                                                                                                                                                            |
| `settings.backoffStrategy` | `computeBackoffMs(max(1, attemptsMade), retry, random)`                                                                                                                                                                                      |

- Failure hook (`runtime.ts:194-205`): on BullMQ `failed`, if processing attempts are exhausted or the job "stalled more than allowable limit", it calls `DeliveryProcessor.onProcessingExhausted` (`delivery-processor.ts:478`), which writes a DLQ row with reason `processing_error`.
- Graceful shutdown (`runtime.ts:311`): stop taking work, wait up to `WORKER_SHUTDOWN_TIMEOUT_MS` (30 s), then `worker.close(true)`. Compose gives 45 s (`stop_grace_period`). A job cut off keeps its lock until expiry and is redelivered, which is at-least-once by design.
- Worker health server on `WORKER_HEALTH_PORT` 9464 (`health-server.ts`; `/health`, `/ready`, `/metrics`).

### 1.6 Pre-flight and security guards (`DeliveryProcessor.process`, `delivery-processor.ts:105-233`, then `attempt`, `:235`)

In order:

| #   | Lines   | Guard                                                                                                                                                                          | Outcome when it trips                                             |
| --- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| 1   | 118-135 | Load event and target (`Promise.all`). Missing or inactive target.                                                                                                             | `skipped` (no retry, no DLQ)                                      |
| 2   | 137-144 | `policy.get(event.tenantId)`                                                                                                                                                   | `skipped: organization_missing`                                   |
| 3   | 146-171 | `policy.delivery.allowed` (suspended org). Hold with `defer(policyRecheckMs)` without consuming retries. After `DELIVERY_POLICY_MAX_HOLD_MS`, DLQ `delivery_blocked:<reason>`. | defer or DLQ                                                      |
| 4   | 178-191 | Organization delivery rate (`RedisRateLimiter.consume("delivery-org", tenantId, …)`)                                                                                           | `defer(retryAfterMs ≥ 50)`                                        |
| 5   | 193-205 | Target rate limit (`consume("delivery", targetId, …)`); bucket = `target.rateLimitPerSec` (burst 2×) else `RATE_LIMIT_DELIVERY_*` (20 burst, 10/s)                             | `defer`                                                           |
| 6   | 207-226 | Organization concurrency lease (`ConcurrencyLimiter.acquire`, lease = lock duration, renewed by `keepAlive` while the attempt runs, released in `finally`)                     | `defer(250-1000 ms)`                                              |
| 7   | 246-266 | `RedisCircuitBreakerStore.acquirePermission(targetId)`; fails **open** on a Redis error                                                                                        | open → `defer(CB_OPEN_DURATION_MS)`                               |
| 8   | 275-297 | `encryption.decrypt(event.payloadCiphertext)` and target headers (GCM tag failure = tampering)                                                                                 | immediate DLQ `permanent_failure:payload_integrity`, nothing sent |
| 9   | 307-321 | `ssrfSafeRequest` (below)                                                                                                                                                      | classified                                                        |

All waits use `defer` (`:654`): `job.moveToDelayed(now + delay, token)` then `throw new DelayedError()`. Waiting on a limiter, breaker or hold **does not consume retry budget**.

**Headers injected** (`buildHeaders`, `:568-584`), on top of the tenant's decrypted custom headers:

| Header                                           | Value                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------- |
| `Content-Type`                                   | original `payloadMetadata.contentType`, else `application/octet-stream` |
| `User-Agent`                                     | `PulseHook/1.0 (+webhook-delivery)`                                     |
| `Idempotency-Key` and `X-PulseHook-Event-Id`     | `event.id` (consumers dedupe on it)                                     |
| `X-PulseHook-Event-Type`, `X-PulseHook-Provider` | from the event                                                          |
| `X-PulseHook-Delivery-Attempt`                   | 1-based attempt number                                                  |

> There is no `X-PulseHook-Signature` on outbound requests, and no outbound HMAC step (see §0). Consumers authenticate PulseHook through the custom target headers the tenant configured (stored as an AES-GCM envelope, `DeliveryTarget.headersCiphertext`).

**SSRF pipeline (`packages/security`).**

1. `ssrfSafeRequest` (`outbound-client.ts:58`) loops per hop. Each hop calls `validateDestination` (`ssrf.ts:100`):
   - `new URL`, protocol allowlist (`https:` only unless `DELIVERY_ALLOW_HTTP`; `config` refuses that under `NODE_ENV=production`);
   - a literal IP is checked directly; a hostname goes through `dns.lookup(all, verbatim)`, which honours `/etc/hosts` (`defaultDnsResolver`, `:70`);
   - `isAddressBlocked` (`:49`): `isHardBlockedIp` (metadata and link-local, never overridable), then private ranges unless `allowPrivateNetwork` or the operator's `DELIVERY_PRIVATE_NETWORK_ALLOWLIST` CIDR covers it (`cidr.ts`);
   - **fail closed**: if _any_ resolved address is blocked, the whole hostname is rejected (`:156-160`);
   - DNS failure → `DnsResolutionError`, a retryable, non-SSRF error.
2. IP pinning: `buildPinnedConnector` (`ssrf.ts:248`) dials only the already-validated addresses (RFC 8305 staggered fallback, max 4 attempts, 250 ms stagger). It keeps the original hostname as TLS `servername`, so certificate checks still use the real name, and there is no second DNS lookup to rebind.
3. Connection reuse: an optional `OutboundConnectionPool` (`outbound-pool.ts`, `DELIVERY_KEEP_ALIVE`, ADR-024) keys pools by endpoint plus validated address. Validation still runs on every request.
4. Redirects are followed manually (`maxRedirections: 0`, `:101`): each `Location` is re-validated from scratch, and a blocked hop is tagged `stage: "redirect"` (`:74-76`). Exceeding `DELIVERY_MAX_REDIRECTS` (3) raises `SsrfBlockedError`.

### 1.7 HTTP dispatch and consumer handshake

`this.send` is `ssrfSafeRequest` (`delivery-processor.ts:102`; injectable only for tests). The call (`:307-321`) is `POST`, with the decrypted body as a `Buffer`:

| Timeout / limit                          | Effective value                                                                                                            | Config default |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Connect                                  | `DELIVERY_CONNECT_TIMEOUT_MS`                                                                                              | 5 000 ms       |
| Headers, and silence between body chunks | `min(DELIVERY_HEADERS_TIMEOUT_MS, target.timeoutMs)`, per hop                                                              | 10 000 ms      |
| Whole request (deadline)                 | `min(DELIVERY_TOTAL_TIMEOUT_MS, target.timeoutMs)`, across DNS validation, every redirect hop, headers and body            | 15 000 ms      |
| Max response bytes                       | `DELIVERY_MAX_RESPONSE_BYTES`, with `truncateOversizedBody: true` so a large 2xx body never turns a success into a failure | 1 MiB          |
| Redirects                                | `DELIVERY_MAX_REDIRECTS`                                                                                                   | 3              |

Inside `ssrfSafeRequest`: one `AbortSignal.timeout(requestTimeoutMs)` for the whole call, which also outruns DNS validation; each hop is `undiciRequest(validated.url, {method, headers, body, dispatcher, maxRedirections: 0, signal, headersTimeout, bodyTimeout})` (`outbound-client.ts`), and when the deadline fires the call throws `RequestDeadlineError`; on a non-redirect the body is read with `readCapped` (`:149`) and the result is returned as `OutboundResponse { statusCode, headers, body, finalUrl, redirectCount, bodyTruncated }`. A non-pooled dispatcher is closed in `finally` (`:144`).

### 1.8 Response capture and audit logging

After `send` returns or throws, `attempt()` measures `latencyMs = round(hrtime delta / 1e6)` (`:345`), the value the brief calls `executionMs`. The DB column is `delivery_attempts.latency_ms`.

**Classification** (`apps/worker/src/delivery/failure-classifier.ts`; category sets in `packages/core/src/retry-policy.ts`):

| Input                                                     | `DeliveryOutcome`   | `FailureCategory`                         | Retryable |
| --------------------------------------------------------- | ------------------- | ----------------------------------------- | --------- |
| HTTP 2xx (`:149-151`)                                     | `success`           | none                                      | no        |
| 408 / 429 / 5xx                                           | `retryable_failure` | `http_408` / `http_429` / `http_5xx`      | yes       |
| other 4xx and 3xx not followed                            | `permanent_failure` | `http_4xx` / `unknown`                    | no        |
| connect or header/body timeout (`UND_ERR_*`, `ETIMEDOUT`) | `timeout`           | `connect_timeout` / `request_timeout`     | yes       |
| `ECONNRESET`, `EPIPE`, `UND_ERR_SOCKET`                   | `retryable_failure` | `connection_reset`                        | yes       |
| `ECONNREFUSED`, `EHOSTUNREACH`, `ENETUNREACH`             | `retryable_failure` | `connection_refused`                      | yes       |
| `DnsResolutionError`, `EAI_AGAIN`, `ENOTFOUND`            | `retryable_failure` | `dns_transient`                           | yes       |
| `SsrfBlockedError`                                        | `ssrf_blocked`      | `ssrf_blocked` or `malformed_destination` | no        |
| anything else                                             | `retryable_failure` | `unknown` (bounded by the retry policy)   | yes       |

**Persist** (`storage.createDeliveryAttempt`, `:376-390`; `postgres-storage-repository.ts:803`) writes one `DeliveryAttempt` row (`schema.prisma:209`), with its delivery chain (`outboxRecordId`) and request size (`requestBytes`): the facts an extension meters from (`listAttemptFacts`, ADR-027). Nothing here writes usage:

| Column                                                         | Value                                                                                                                                                                                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tenantId`, `eventId`, `targetId`, `attemptNumber`, `isReplay` | from the job                                                                                                                                                                                                                               |
| `outboxRecordId`, `requestBytes`                               | the job's outbox row (the delivery chain), and the request body's length                                                                                                                                                                   |
| `httpStatus`                                                   | `response?.statusCode ?? null`                                                                                                                                                                                                             |
| `outcome`, `errorCategory`                                     | from the classifier                                                                                                                                                                                                                        |
| `latencyMs`                                                    | measured above                                                                                                                                                                                                                             |
| `errorCode`                                                    | failures only: `HTTP_<status>`, else the error's `code` or `name` (`attemptErrorCode`, `failure-classifier.ts:138`), ≤ 64 chars                                                                                                            |
| `responseHeaders`                                              | **failures with a response only**: `sanitizeResponseHeaders` (`response-capture.ts:36`): lowercased, ≤ 64 headers, values ≤ 512 chars, sensitive names (`authorization`, `cookie`, `set-cookie`, `x-api-key`, and anything matching `token | secret | signature | password | credential | api-key | session | auth`) replaced by `[REDACTED]` |
| `responseBody`                                                 | **failures with a response only**: `truncateResponseBody` (`:86`): UTF-8, NULs stripped, capped at `MAX_RESPONSE_BODY_CHARS` = 4000                                                                                                        |

So a successful (2xx) attempt stores status, latency and outcome but **no** response headers or body. The organization delivery-logs endpoint (`GET /api/v1/organizations/:org/delivery-logs`, `control-plane.controllers.ts:484`) additionally passes stored bodies through `presentDeliveryLog` → `maskSecretsInText` (`apps/api/src/management/presenters.ts:127-129`), a best-effort read-time mask for bearer tokens, JWTs, prefixed keys and `password: …` pairs. The per-event `GET /api/v1/events/:eventId/attempts` route uses plain `presentAttempt` (no masking).

**Bookkeeping order after the attempt row** (`:398-469`):

1. a `delivery.attempted` realtime event (Redis pub/sub → SSE);
2. circuit breaker (`recordBreaker`, `:620`): a non-retryable response (2xx or 4xx) counts as _success_ (the target is up); a retryable failure counts as _failure_; an SSRF block counts as neither. It flips the `DeliveryTarget` breaker snapshot only on a state change. A breaker failure never fails the job;
3. `2xx`: `updateEventStatus(delivered)`, an `event.delivered` event, return `delivered` (job completes);
4. retryable and `attempt < maxAttempts`: `computeBackoffMs(attempt, effectiveRetryPolicy)` (§1.9);
5. otherwise: DLQ (§1.9).

A failure to write the attempt row is logged and **not** rethrown (`:391-396`): re-throwing would make BullMQ retry the job and re-send an already-delivered webhook.

`config.retry` merged with `target.retryPolicyOverride` gives the effective policy (`effectiveRetryPolicy`, `:71`). Logging is by destination **origin** only (`safeOrigin`, `:76`). No body, header or secret is logged.

### 1.9 Retries, backoff and the dead-letter queue

**Retry scheduling.** Delivery retries are owned by the processor, not by BullMQ's `attempts` counter (`jobs.ts:279-285`). `attempt` lives in `job.data`:

```ts
const delay = computeBackoffMs(attempt, retryPolicy, this.deps.random);   // delivery-processor.ts:453
await job.updateData({ ...job.data, attempt: attempt + 1 });               // :456
return this.defer(job, token, delay, ...);                                  // moveToDelayed + DelayedError
```

`computeBackoffMs` (`packages/core/src/retry-policy.ts:63`): `delay = min(maxDelay, baseDelay × 2^(attempt−1))`, plus uniform jitter up to `delay × jitterFactor`. Defaults: `RETRY_MAX_ATTEMPTS` 8, base 1 000 ms, max 300 000 ms, jitter 0.2. BullMQ's own `attempts` and `backoffStrategy` apply only to _processing_ errors, such as a thrown database failure.

**DLQ write** (`DeliveryProcessor.deadLetter`, `:586-618`) runs `storage.createDeadLetterEvent` (`postgres-storage-repository.ts:895`, model `DeadLetterEvent`, `schema.prisma:237`: `reason`, `attemptCount`, `lastErrorCategory`, `lastAttemptId`), sets the event `dead_lettered`, increments `dlqEvents{reason}`, and publishes `event.dead_lettered`.

| Trigger                                                  | `reason`                              | Source                              |
| -------------------------------------------------------- | ------------------------------------- | ----------------------------------- |
| Retryable failure and `attempt >= maxAttempts`           | `retries_exhausted`                   | `:461-465`                          |
| Non-retryable failure (4xx, SSRF block)                  | `permanent_failure:<category>`        | `:461-465`                          |
| AES-GCM tag failure                                      | `permanent_failure:payload_integrity` | `:284-296`                          |
| Organization hold exceeded `DELIVERY_POLICY_MAX_HOLD_MS` | `delivery_blocked:<reason>`           | `:153-158`                          |
| BullMQ gave up (processing errors or stalls)             | `processing_error`                    | `onProcessingExhausted`, `:478-500` |

A DLQ entry is not terminal: `POST /api/v1/dlq/:deadLetterId/replay` (§1.4) re-enters the pipeline with `origin = dlq_replay`, and the attempts are flagged `isReplay = true`. Management reads: `GET /api/v1/tenants/:tenantId/dlq` (`management.controllers.ts:158`), `GET /api/v1/events/:eventId/attempts` (`:245`).

### 1.10 Try it

```bash
# generic provider: header X-PulseHook-Signature: sha256=<hex HMAC-SHA256(secret, rawBody)>
BODY='{"hello":"world"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SOURCE_SECRET" -hex | sed 's/^.* //')
curl -i -X POST "http://localhost:8080/api/v1/webhooks/ingest/$TENANT_ID?source=$SOURCE_ID" \
  -H 'Content-Type: application/json' \
  -H "X-PulseHook-Signature: sha256=$SIG" \
  -H 'Idempotency-Key: demo-1' \
  --data-binary "$BODY"
# 202 {"status":"accepted","eventId":"…","queuedDeliveries":N}   (200 "duplicate" on the second call)
```

## 2. Docker architecture, build and execution

Files: `Dockerfile`, `docker-compose.yml`, `docker-compose.inspect.yml`, `.dockerignore`, `docker/seccomp-io-uring.json`, `docker/echo-server.mjs`, `scripts/generate-dev-env.sh`, `scripts/verify-stack.mjs`.

### 2.1 Multi-stage build pipeline (`Dockerfile`)

One Dockerfile produces **four deployable targets** (`api`, `worker`, `dashboard`, `migrate`) from shared stages. `# syntax=docker/dockerfile:1.7` enables BuildKit cache mounts.

```mermaid
flowchart LR
    base["base<br/>node:22.23.2-bookworm-slim<br/>corepack, pnpm 9.15.0"] --> build
    build["build<br/>+ build-essential, cmake, ninja, rustup<br/>pnpm fetch, install, turbo build<br/>pnpm deploy --prod"] --> api
    build --> worker
    build --> dashboard
    runtime["runtime<br/>node:22.23.2-bookworm-slim<br/>openssl, USER node, NODE_ENV=production"] --> api
    runtime --> worker
    runtime --> dashboard
    mig["migrate<br/>node:22.23.2-bookworm-slim<br/>prisma@5.22.0 + prisma/ dir"]
    api["api target<br/>ports 3000 and 8080"]
    worker["worker target<br/>port 9464"]
    dashboard["dashboard target<br/>port 3001, Next standalone"]
```

| Stage       | Lines  | Contents and purpose                                                                                                                                                                                                                               |
| ----------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `base`      | 19-28  | `node:${NODE_VERSION}-bookworm-slim` (22.23.2, matching `.nvmrc`); `corepack enable` and `corepack prepare pnpm@9.15.0`; `PNPM_HOME`, telemetry off (`TURBO_TELEMETRY_DISABLED`, `NEXT_TELEMETRY_DISABLED`, `CHECKPOINT_DISABLE`); `WORKDIR /repo` |
| `build`     | 30-54  | Installs `build-essential cmake ninja-build curl openssl`, then Rust via `rustup` (minimal profile). Compiles **inside** the image, so the `.node` binaries always match the runtime's libc, arch and OS, never a host binary.                     |
| `runtime`   | 57-63  | Clean `bookworm-slim` with only `openssl ca-certificates`; `NODE_ENV=production`; `USER node`. No compilers, no pnpm, no source tree.                                                                                                              |
| `api`       | 66-72  | `/out/api` from `build`; `EXPOSE 3000 8080`; `CMD node dist/main.js`                                                                                                                                                                               |
| `worker`    | 75-80  | `/out/worker`; `EXPOSE 9464`; `CMD node dist/main.js`                                                                                                                                                                                              |
| `dashboard` | 83-90  | Next.js **standalone** output (`.next/standalone` + `.next/static`); `PORT=3001`; `CMD node apps/dashboard/server.js`                                                                                                                              |
| `migrate`   | 93-101 | Standalone: `npm i -g prisma@5.22.0`, copies only `prisma/`; `CMD prisma migrate deploy --schema prisma/postgres/schema.prisma`                                                                                                                    |

**Optimisations**

- **Lockfile-keyed dependency layer** (`Dockerfile:37-40`): `COPY pnpm-lock.yaml pnpm-workspace.yaml .npmrc` then `pnpm fetch --frozen-lockfile`. Source edits do not invalidate it.
- **BuildKit cache mounts**: `--mount=type=cache,id=pnpm-store,target=/pnpm/store` on `pnpm fetch`, `pnpm install --offline --frozen-lockfile` and `pnpm deploy`; `id=cargo-registry` on the Turbo build for Cargo's registry.
- **Reproducible, offline install**: `--frozen-lockfile` plus `--offline` after `fetch`.
- **Turborepo scoped build** (`:45-47`): `turbo run build --filter=@pulsehook/api... --filter=@pulsehook/worker... --filter=@pulsehook/dashboard`. It builds the napi-rs crate, the cmake-js addon (llhttp, simdjson and liburing fetched by CMake with SHA-256 checks), `tsc`, Prisma client generation and `next build`.
- **Pruned production trees** (`:52-54`): `pnpm --filter … --prod deploy /out/api` and `/out/worker` produce self-contained trees with workspace packages copied in and devDependencies excluded. `npm_config_ignore_scripts=true` skips lifecycle scripts, because everything was already built and ships via each package's `files`.
- **Small, unprivileged final images**: runtime layer has no build toolchain; runs as `USER node`.
- **`.dockerignore`**: excludes `node_modules`, `dist`, `.next`, `.turbo`, Rust `target`, host-built `packages/ingress-cpp/build`, `.tools`, `.env*` (except `.env.example`), `.git`, and `CLAUDE.md`/`.claude`.
- **Health checks baked into the image** (`HEALTHCHECK`, interval 15 s, timeout 3 s, retries 3): API `GET /health` (`start-period` 20 s), worker `GET /health` on 9464 (20 s), dashboard `GET /healthz` on 3001 (15 s). Written with `node -e fetch(...)` since the slim image has no `curl`.

### 2.2 Service topology (`docker-compose.yml`)

```mermaid
flowchart TB
    subgraph host["Host"]
      P3000["host :3000"]
      P8080[":8080"]
      P3001[":3001"]
    end
    subgraph app["network app (172.29.0.0/24, egress allowed)"]
      api["api<br/>Express :3000 + C++ ingress :8080"]
      worker["worker<br/>:9464 health, not published"]
      dashboard["dashboard :3001"]
      echo["echo 172.29.0.100 :8080<br/>demo consumer"]
    end
    subgraph data["network data (internal: true, no egress)"]
      pg[("postgres 16")]
      mongo[("mongo 7 rs0")]
      redis[("redis 7")]
      es[("elasticsearch 8.15")]
    end
    migrate["migrate (one-shot)"]
    P3000 --> api
    P8080 --> api
    P3001 --> dashboard
    dashboard -->|"PULSEHOOK_API_URL http://api:3000"| api
    api --- pg
    api --- redis
    api -.-> es
    worker --- pg
    worker --- redis
    worker -.-> es
    worker -->|"SSRF-validated deliveries"| echo
    migrate --- pg
```

| Service         | Image / build target                                                                                                                                                         | Ports                                                  | Networks                                   | Health check                                                                  | Depends on                           | Limits |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------ | ------ |
| `postgres`      | `postgres:16-alpine`                                                                                                                                                         | none (internal)                                        | `data`                                     | `pg_isready -U pulsehook -d pulsehook`, 5 s                                   | —                                    | 512 MB |
| `mongo`         | `mongo:7`, `--replSet rs0` (single-node replica set, required for the transactional outbox)                                                                                  | none                                                   | `data`                                     | `mongosh` script that runs `rs.initiate` on first run and passes when PRIMARY | —                                    | 768 MB |
| `redis`         | `redis:7-alpine`, `--appendonly yes --maxmemory 256mb --maxmemory-policy noeviction` (BullMQ requires `noeviction`; AOF keeps queued jobs and breaker state across restarts) | none                                                   | `data`                                     | `redis-cli ping`, 5 s                                                         | —                                    | 384 MB |
| `elasticsearch` | `elasticsearch:8.15.2`, single node, security off, 512 MB heap                                                                                                               | none                                                   | `data`                                     | cluster health ≥ yellow                                                       | —                                    | 1 GB   |
| `kibana`        | `kibana:8.15.2`, profile `kibana` only                                                                                                                                       | `127.0.0.1:5601`                                       | `data`, `app`                              | —                                                                             | elasticsearch healthy                | —      |
| `migrate`       | build target `migrate` → `pulsehook/migrate:local`                                                                                                                           | none                                                   | `data`                                     | (one-shot, `restart: "no"`)                                                   | postgres healthy                     | —      |
| `api`           | target `api` → `pulsehook/api:local`, `init: true`                                                                                                                           | `${API_PORT:-3000}:3000`, `${INGRESS_PORT:-8080}:8080` | `data`, `app`                              | image `HEALTHCHECK` on `/health`                                              | `migrate` completed, `redis` healthy | 512 MB |
| `worker`        | target `worker` → `pulsehook/worker:local`, `init: true`, `stop_grace_period: 45s`                                                                                           | none published (9464 internal)                         | `data`, `app`                              | image `HEALTHCHECK` on 9464                                                   | `migrate` completed, `redis` healthy | 512 MB |
| `dashboard`     | target `dashboard` → `pulsehook/dashboard:local`                                                                                                                             | `${DASHBOARD_PORT:-3001}:3001`                         | `app` only                                 | image `HEALTHCHECK` `/healthz`                                                | `api` healthy                        | 384 MB |
| `echo`          | `node:22.23.2-alpine` running `docker/echo-server.mjs` (mounted read-only)                                                                                                   | none                                                   | `app`, fixed IP `${ECHO_IP:-172.29.0.100}` | `wget /health`                                                                | —                                    | —      |

**Networks.** `data` is `internal: true`: datastores are unreachable from outside and have no egress. `app` carries api, worker, dashboard and echo, and is the worker's egress path for deliveries. Its subnet is `${APP_SUBNET:-172.29.0.0/24}`. `depends_on` ordering is a convenience only: the API and the worker retry the database with bounded backoff (10 attempts, up to 10 s; `runtime.ts:350`) and the API reports `/ready` = 503 until dependencies answer.

**Environment injection.**

- The shared anchor `x-app-env: &app-env` is merged into `api` and `worker` (`<<: *app-env`). Required secrets use `${VAR:?…}` so compose **refuses to start** rather than falling back to an insecure default: `POSTGRES_PASSWORD`, `ADMIN_API_KEY`, `ENCRYPTION_KEY_CURRENT`, and, for the dashboard, `DASHBOARD_SESSION_SECRET`. `scripts/generate-dev-env.sh` writes a fresh `.env` with random secrets, and refuses to overwrite one while Docker volumes from an earlier run exist (their data is bound to the old secrets).
- `NODE_ENV` defaults to `production`. The generator sets `development` plus `DELIVERY_ALLOW_HTTP=true` **only** so the plain-HTTP echo consumer works. The config layer rejects `DELIVERY_ALLOW_HTTP` in production. Otherwise the echo IP `172.29.0.100/32` is opened narrowly via `DELIVERY_PRIVATE_NETWORK_ALLOWLIST`.
- `api`-only: `PORT=3000`, `INGRESS_MODE` (`native`), `INGRESS_PORT` 8080, `INGRESS_IO_BACKEND` (`auto`), `INGRESS_THREADS` (1), `INGRESS_BODY_MODE` (`copy`).
- `worker`-only: `WORKER_CONCURRENCY` (10), `WORKER_HEALTH_PORT` 9464, `WORKER_SHUTDOWN_TIMEOUT_MS` 30000.
- `DATABASE_URL`'s scheme selects the driver (`postgresql://` → Prisma, `mongodb://` → Mongoose). Compose defaults to PostgreSQL. `REDIS_URL=redis://redis:6379`.
- Volumes: `pgdata`, `mongodata`, `redisdata`, `esdata`.

**Security hardening on the api container.** `security_opt: seccomp:${API_SECCOMP_PROFILE:-./docker/seccomp-io-uring.json}`. The profile is Docker's default (moby v27.3.1) plus `io_uring_setup/enter/register`, applied to the `api` service only. With `API_SECCOMP_PROFILE=builtin`, io_uring is denied (`EPERM`) and the ingress falls back to epoll (ADR-003).

**Inspection overlay.** `docker-compose.inspect.yml` (opt-in, **local development only**) publishes PostgreSQL, Redis and MongoDB on `127.0.0.1` (`5432`, `6379`, `27017`, overridable) through a masquerade-disabled `inspect` network. Redis and Mongo have no password in that mode.

### 2.3 Commands

**Toolchain and workspace** (host development; Rust and CMake are off the default `PATH` on the reference machine):

```bash
export PATH="$PWD/.tools/venv/bin:$HOME/.cargo/bin:$PATH"
./scripts/bootstrap-native-toolchain.sh            # once: cmake + ninja into .tools/, rustup clippy
pnpm install --store-dir ~/snap/code/259/.local/share/pnpm/store/v3 --prefer-offline
pnpm build                                         # napi-rs + cmake-js addon + tsc + Prisma + Next (turbo)
pnpm lint && pnpm typecheck && pnpm format:check
PULSEHOOK_REQUIRE_NATIVE=1 pnpm test:unit
pnpm test:integration                              # Testcontainers: needs a running Docker engine
```

The `--store-dir` flag is a workaround for this machine's snap-installed pnpm store (a plain `pnpm install` hangs on a TTY-less purge prompt). Elsewhere `pnpm install --frozen-lockfile` is enough.

**Build and start the containerised stack:**

```bash
./scripts/generate-dev-env.sh                      # writes .env with random secrets (kept if it exists)
docker compose build                               # or: docker compose build api worker dashboard migrate
docker compose up -d --build                       # migrate runs first, then api, worker, dashboard, echo
docker compose ps -a
docker compose logs -f api worker
```

**Migrations** (PostgreSQL only; MongoDB creates collections and indexes when the adapter connects):

```bash
docker compose run --rm migrate                    # prisma migrate deploy --schema prisma/postgres/schema.prisma
# already part of `up`: api and worker wait for `migrate` to complete successfully
```

Migrations are forward-only and must be backward compatible (expand → deploy → contract).

**Variants:**

```bash
API_SECCOMP_PROFILE=builtin docker compose up -d api          # io_uring denied → epoll
INGRESS_MODE=node docker compose up -d api                    # Express ingest path instead of the C++ addon
docker compose --profile kibana up -d kibana                  # Kibana on 127.0.0.1:5601
docker compose -f docker-compose.yml -f docker-compose.inspect.yml up -d    # loopback DB ports (dev only)
docker compose up -d --scale worker=3                         # more worker replicas (outbox claims use SKIP LOCKED)
```

**Verify the running stack:**

```bash
EXPECT_INGRESS_BACKEND=io_uring node scripts/verify-stack.mjs # use epoll when seccomp is builtin
curl -fs http://localhost:3000/health ; curl -fs http://localhost:3000/ready
```

**Stop and reset:**

```bash
docker compose stop        # containers and data kept; worker gets 45 s to drain
docker compose down        # remove containers, keep volumes
docker compose down -v     # DELETES every row, job and log; also delete .env before regenerating
```

**Production notes.**

- Build the same targets, tag and push them (`docker build --target api -t <registry>/pulsehook-api:<tag> .`, likewise `worker`, `dashboard`, `migrate`).
- Run `migrate` once per deploy **before** rolling `api` and `worker`.
- Supply every `${VAR:?}` secret from a secret manager (`*_FILE` variants exist for secrets, commit `1894851`), keep `NODE_ENV=production` and `DELIVERY_ALLOW_HTTP=false`, and set `METRICS_AUTH_TOKEN` (production refuses an open `/metrics` unless `METRICS_ALLOW_UNAUTHENTICATED=true`).
- Give the api container the io_uring seccomp profile (or accept epoll), and keep the datastores on a network with no route out.
- Scale `worker` horizontally. Cluster-wide jobs (`event.outbox-publish` and those an edition registers) are BullMQ job schedulers upserted idempotently by every worker, so N workers still produce one run per tick.

## 3. Failure-mode summary

| Failure                                               | Behaviour                                                                                                                     | Where                                                |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Redis down during ingest                              | Rate limiter fails **open** (degraded metric); idempotency acquire errors → `InfrastructureError` 503 (safe to retry)         | `rate-limiter.ts:79-98`, `ingestion.service.ts:180`  |
| DB down during ingest                                 | Idempotency key and quota released; 503                                                                                       | `ingestion.service.ts:251-279`                       |
| Enqueue fails after commit                            | Event is durable, rows stay `pending`; `event.outbox-publish` re-enqueues                                                     | `outbox-publisher.ts:57-83`, `outbox-publish-job.ts` |
| Publisher crashes between enqueue and mark-published  | Re-enqueue is a no-op (deterministic job id)                                                                                  | `jobs.ts:313`                                        |
| Worker dies mid-delivery                              | Lock expires, job re-queued (max 2 stalls); the webhook may be sent twice, hence consumers dedupe on `Idempotency-Key`        | `delivery-queue.ts:232`, ADR-017                     |
| Target down                                           | Retry with exponential backoff, breaker opens after `CB_FAILURE_THRESHOLD` (5); open circuit defers without spending attempts | `delivery-processor.ts:247-266`, `:428-459`          |
| Redirect or DNS rebinding to an internal address      | Blocked, recorded as `ssrf_blocked`, DLQ `permanent_failure:ssrf_blocked`, no retry                                           | `ssrf.ts:156`, `outbound-client.ts:74`               |
| Attempt row cannot be written after a successful send | Logged, not retried, to avoid a duplicate delivery                                                                            | `delivery-processor.ts:391-396`                      |
| Payload or header ciphertext tampered                 | Never sent; immediate DLQ `payload_integrity`                                                                                 | `delivery-processor.ts:275-297`                      |
