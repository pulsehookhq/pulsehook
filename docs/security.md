# PulseHook Security Model

This document describes the controls that are actually implemented and the tests that prove them. Design rationale is in [`architecture.md`](architecture.md) (ADR-002 to ADR-022; the SaaS control plane's identity and authorization model is ADR-019).

## Trust boundaries

| Boundary                                                                                                   | Who crosses it                                                          | How it is authenticated                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Webhook ingress** `POST /api/v1/webhooks/ingest/:tenantId?source=` on the **native ingress port (8080)** | External providers (untrusted network)                                  | The C++ ingress enforces framing, limits and content type first. Then the per-source provider signature over the **raw body** is verified in constant time by the Rust module. No admin credentials are accepted or needed. The ingest route is **not** served on the management port.                                                      |
| **Management API** `/api/v1/*`                                                                             | Operators (directly or through the operator console), customer API keys | `Authorization: Bearer <credential>`: an operator key or a customer API key (`phk_…`), or a credential an edition adds, enforced by a **global** guard: every route is protected unless it is explicitly marked `@Public()` (ingest, health, SSE-with-ticket). Every organization route then passes the central permission check (ADR-019). |
| **Realtime stream** `GET /api/v1/stream`                                                                   | Dashboard server / operators                                            | Single-use ticket (≤ 5 min TTL, `GETDEL`), obtained with a bearer key.                                                                                                                                                                                                                                                                      |
| **Dashboard** (browser → Next.js server)                                                                   | Operators                                                               | Sealed session cookie (AES-256-GCM, httpOnly, `SameSite=Strict`, `Secure` in production, 8 h). The API key never reaches browser JavaScript.                                                                                                                                                                                                |
| **Outbound delivery** (worker → internet / internal)                                                       | Worker                                                                  | SSRF policy on every hop (ADR-011), IP pinning against DNS rebinding (ADR-012).                                                                                                                                                                                                                                                             |
| **Data stores**                                                                                            | API, worker, migrate job                                                | Compose places them on an `internal` network with no published ports and no egress.                                                                                                                                                                                                                                                         |

A valid webhook signature never grants management access (tested: a request carrying only a signature header gets 401 on management routes).

## Native ingress (C++)

The webhook port is served by `packages/ingress-cpp`, so malformed and hostile HTTP is rejected in C++ before any JavaScript runs. Every rule below has a doctest case, and the real-socket rules run on both the io_uring and epoll backends.

**Framing and request smuggling.**

- llhttp runs strict, with **every lenient flag explicitly off**.
- Rejected with `400` and the connection closed (it is never reused after a framing error):
  - `Transfer-Encoding` together with `Content-Length`;
  - duplicate `Content-Length`;
  - repeated `Transfer-Encoding` header lines (they combine into one list, which is never exactly `chunked`);
  - any `Transfer-Encoding` other than exactly `chunked`;
  - obsolete line folding;
  - bare-LF line endings;
  - NUL or control characters in header values;
  - a missing `Host` on HTTP/1.1;
  - protocol upgrades;
  - garbage before the request line.
- HTTP versions other than 1.0/1.1 get `505`. Methods outside `GET HEAD POST PUT DELETE PATCH OPTIONS` get `405`.
- **No pipelined concurrency.** The parser pauses at the end of each message and never consumes bytes of the next request until the current response has been written. A smuggled "second request" is therefore never parsed in the context of the first.

**Limits** (all configurable, all tested). Framing and limit errors send the status and then close the connection. The in-flight `503` keeps the connection open, because the client did nothing wrong.

| Limit                    | Default             | Response                                                                             |
| ------------------------ | ------------------- | ------------------------------------------------------------------------------------ |
| Request line             | 8 KiB               | `414`                                                                                |
| Header section           | 16 KiB              | `431`                                                                                |
| Single header name/value | 8 KiB               | `431`                                                                                |
| Header count             | 64                  | `431`                                                                                |
| Body                     | `MAX_PAYLOAD_BYTES` | `413`, **before any body byte is read**; chunked bodies are checked per chunk header |
| Requests per connection  | 100                 | close                                                                                |
| Connections              | 2048                | accepted and closed immediately                                                      |
| In-flight requests       | 1024                | `503`                                                                                |
| Native body memory       | 64 MiB              | `503` before the body is read (ADR-005)                                              |

**Timeouts.**

- Header read: 10 s. This is the slowloris guard; it answers `408`.
- Body read: 30 s, `408`.
- Keep-alive idle: 5 s.
- Application response: 30 s, `503`. A late application response is then discarded as stale.

**Routing and content type.**

- Only `POST /api/v1/webhooks/ingest/{id}` and `GET|HEAD /healthz` exist. Everything else is `404`/`405`, including every management route, so the management API cannot be reached through the webhook port.
- Ids must match `[A-Za-z0-9_-]{1,128}` and are not percent-decoded.
- Bodies must be `application/json`, `application/*+json` (validated by simdjson; invalid → `400 MALFORMED_BODY`) or `application/x-www-form-urlencoded`; anything else → `415`.
- The signature is verified over the exact received bytes, never a re-serialization.

**Response integrity.** Application-supplied response headers are filtered in C++:

- names must be RFC 9110 tokens;
- values may not contain CR, LF or NUL;
- `content-length`, `connection`, `transfer-encoding` and `server` are owned by the serializer.

Header injection and response splitting through the native path are therefore impossible (tested).

**Memory safety of the native code.**

- C++20 with RAII ownership: `UniqueFd`, `unique_ptr` body buffers, one owner at a time.
- `-Wall -Wextra -Wpedantic -Wshadow -Wnull-dereference -Wformat=2 -Werror` and `-fstack-protector-strong` on our sources.
- CI runs the whole core (parser, router, JSON, budget, both event loops, the protocol driver over real sockets) under **ASan + UBSan** (`-fno-sanitize-recover=all`) and under **TSan**.
- **Coverage-guided fuzzing (libFuzzer)** runs in CI on GitHub's `ubuntu-24.04` runners (clang 18, ASan + UBSan, with llhttp and simdjson instrumented too).
  - The HTTP target checks that every accepted message obeys the framing, smuggling and limit rules, and that segmentation never changes what is accepted. The JSON target checks the inspector.
  - Each CI run fuzzes each target for 4 minutes and continues from the previous run's corpus; a nightly workflow runs them for 30 minutes each on the default branch and opens an issue on a crash.
  - It found the repeated-`Transfer-Encoding` gap fixed on 2026-09-19.
- A seeded random-mutation test also feeds 3000 mutated requests through parser, router and JSON inspector under ASan+UBSan on every build (gcc).
- io_uring operations free their state only on completion, including after cancellation, so no completion can reference freed connection memory.

**Addon lifetime (Node-API).**

- No pointer ever reaches JavaScript. Request ids encode `(thread, slot, generation)`, and a stale or unknown id is ignored and counted.
- C++ exceptions never cross the Node-API boundary.
- The ThreadSafeFunction queue is bounded; overflow is `503` from C++.
- Shutdown order is fixed: stop accepting, drain until the grace deadline, force-close, join threads, then release the ThreadSafeFunction.
- An env cleanup hook stops the threads if the environment is torn down without `close()`. Tested for `process.exit` and for terminating a worker thread with a request in flight.
- Vendored llhttp/simdjson symbols are linked `-Bsymbolic` with `--exclude-libs,ALL`. Node itself exports a different llhttp; without this the addon's calls resolved to Node's copy, with a different struct layout. That was found in testing and fixed.

**io_uring and seccomp.** io_uring has been a significant source of Linux kernel privilege-escalation bugs, which is why Docker's default seccomp profile denies it.

- PulseHook opens it **only for the api container**, with `docker/seccomp-io-uring.json`: moby v27.3.1's default profile plus `io_uring_setup`, `io_uring_enter` and `io_uring_register`, and nothing else.
- Hardened deployments should set `API_SECCOMP_PROFILE=builtin`. The ingress then detects `EPERM` and runs on epoll, which the benchmarks show costs little (`docs/performance.md`).
- The selected backend is exported as `pulsehook_ingress_backend_info{backend}`, so a fleet's exposure is visible.

## Authentication and authorization

- **Keys:** `ADMIN_API_KEY` (≥ 32 chars) is an all-tenant admin key. `API_KEYS_JSON` defines scoped keys that are stored **only as SHA-256 digests**. Presented keys are hashed and compared with `timingSafeEqual` against every candidate, with no early exit, so neither content nor length leaks through timing.
- **Roles:** `viewer` (read) < `operator` (targets, replay) < `admin` (tenants, sources, decrypted payload view). Minimum roles are declared per route (`@RequireRole`).
- **Tenant isolation:** scoped keys list the tenants they can access. A resource in another tenant returns **404, not 403**, so ids cannot be probed. Tenant-scoped keys cannot create tenants. Tested end to end.
- **Admin rate limit:** per principal (token bucket, 60 burst / 20 per second).
- **Metrics:** `GET /metrics` (API, and the worker's health port) requires `Authorization: Bearer <METRICS_AUTH_TOKEN>` when the token is set, compared in constant time. **In production the configuration refuses to start without a token** unless `METRICS_ALLOW_UNAUTHENTICATED=true` acknowledges serving it openly (for example on a private scrape network). Development and test stay open. Do not route `/metrics` through a public ingress either way.

### Customer API keys and permissions

- **Customer API keys.**
  - Format `phk_<12-char prefix>_<256-bit secret>`, stored as SHA-256 only, shown once.
  - Scopes are a subset of the creator's permissions, limited to the API-key scopes (the gateway's, plus those an edition declares), and never include managing keys, reading the audit log or reading payloads.
  - Optional project binding and expiry. Revocation and expiry take effect on the next request; `lastUsedAt` is recorded.
- **Permissions.** One vocabulary lists the gateway's permissions and the operator roles' grants; an edition declares its own permissions and grants its members' roles through the membership directory. `AccessRules` refuses a declaration that redeclares a gateway permission or gives platform administrators more than read access. Code never compares role names. The API answers:
  - **404** when the principal cannot see the organization (existence is not revealed);
  - **403** when it can see the organization but lacks the permission;
  - **403 `ORGANIZATION_SUSPENDED`** for mutations on a suspended organization, except the permissions an edition declares allowed while suspended.
- **Organization ids from clients are never trusted.** The organization comes from the URL and is checked against the caller's memberships. Resource routes derive it from the resource. A project-bound key is confined to its project.

User accounts, sessions, sign-in throttling, email verification, password reset, two-factor authentication, single sign-on, invitations and platform administration belong to the commercial layer, which is not part of this repository.

## Secret handling

- **Provider signing secrets:** generated server-side (256-bit) when not supplied, **returned once** at creation, stored encrypted, decrypted only in the ingestion path right before verification, and zeroed after use.
- **Target custom headers** (such as downstream `Authorization`): validated (header-name charset, no CR/LF/NUL, reserved and hop-by-hop headers refused), stored encrypted, never returned by the API (`hasCustomHeaders: true` only), and never shown in the dashboard.
- **Configuration:** secrets come only from the environment. `.env` is gitignored and `scripts/generate-dev-env.sh` creates it with random values (mode 600). Compose refuses to start without the required secrets (`${VAR:?}`). There are no insecure fallbacks. On invalid configuration the process exits with a list of issue descriptions, never the values.
- **Dashboard session secret:** `DASHBOARD_SESSION_SECRET` (32 bytes). A missing or invalid secret fails closed.
- **Customer API keys** are stored only as SHA-256 hashes; the raw key is shown once, at creation.

## Secrets from files

Any of `DATABASE_URL`, `REDIS_URL`, `ADMIN_API_KEY`, `API_KEYS_JSON`, `ENCRYPTION_KEY_CURRENT`, `ENCRYPTION_KEYS_JSON`, and `METRICS_AUTH_TOKEN` can be supplied as `<NAME>_FILE=/path` (the Docker and Kubernetes secrets convention) instead of `<NAME>`. Environment variables are readable through `/proc/<pid>/environ`, `docker inspect` and crash dumps; a mounted file can have tighter permissions and be rewritten by a secret manager. The file's contents are used with one trailing newline removed. Setting both `<NAME>` and `<NAME>_FILE`, or naming a missing, unreadable or empty file, stops the process at start-up with a message that names the setting and never the value. The same mechanism is how a KMS or vault agent delivers keys.

## Encryption at rest

AES-256-GCM envelopes (version, algorithm, keyId, 96-bit random IV, ciphertext, 128-bit tag) protect payloads, source secrets and target headers. Tampering is detected by the GCM tag, and the worker dead-letters rather than sends a payload that fails authentication. Key rotation works by key id without bulk rewrites. See ADR-013 and `operations.md` → _Key rotation_.

Tests: round-trip, unique IV per encryption, ciphertext/tag tampering, historical-key decryption after rotation, unknown key id, unsupported version (unit); stored-byte tampering → DLQ and no delivery (E2E).

## SSRF

Summary of ADR-011 and ADR-012:

- https only (http only when explicitly enabled outside production);
- every resolved address is validated, failing closed;
- IPv4, IPv6, IPv4-mapped and NAT64 forms are all checked, along with the reserved ranges that embed or stand in for another address: documentation and TEST-NET ranges, IETF protocol assignments, deprecated IPv4-compatible (`::/96`), 6to4 (`2002::/16`), Teredo (`2001::/23`), discard-only and site-local IPv6, and the local-use NAT64 prefix;
- metadata and link-local addresses are hard-blocked;
- private ranges are opened only through an operator CIDR allowlist;
- the socket is pinned to the validated addresses only (the first, with a staggered Happy Eyeballs fallback to the others, never to anything outside the set), while SNI and certificate checks use the original hostname;
- redirects are re-validated from scratch on every hop and are bounded in number;
- a redirect never carries a target's credentials to another origin. A target's custom headers (an `Authorization`, an API key, any token) go only to the origin the tenant configured: a hop to a different origin keeps PulseHook's own headers (`Content-Type`, `User-Agent`, `Idempotency-Key`, `X-PulseHook-*`) and drops the rest, and they are not restored if the chain later returns to the first origin. A `303`, or a `301`/`302` after a `POST`, becomes a body-less `GET`, as in the Fetch standard. A `307`/`308` repeats the request, **including the payload**, at the new location (see "Known limitations").
- every delivery has one deadline, `min(DELIVERY_TOTAL_TIMEOUT_MS, target.timeoutMs)`, covering DNS validation, every redirect hop, the response headers and the body. A destination that trickles its answer a byte at a time, or redirects again and again, is cut off there (`RequestDeadlineError`, retried as `request_timeout`) and cannot hold a worker slot; between body chunks at most `DELIVERY_HEADERS_TIMEOUT_MS` of silence is allowed. An organization's concurrency lease is renewed while its delivery runs;
- deliveries may reuse keep-alive connections, but only through a pool keyed by the validated address, chosen after validation of every request and hop (ADR-024); a blocked address never reaches it.

Tests (unit + real sockets + E2E): private IPv4 ranges, loopback, link-local, cloud metadata (including the IPv4-mapped form and AWS's IPv6 `fd00:ec2::254`), private and ULA IPv6, IPv4-mapped IPv6, NAT64, a hostname resolving to a private IP, mixed public/private DNS answers (the rebinding shape), bracketed IPv6 literals, redirect into metadata, redirect into loopback outside the allowlist, unsupported protocols (`ftp:`, `file:`, `gopher:`), and redirect-loop bounds.

## Webhook source lookups are cached briefly

The ingest path keeps a source and its **encrypted** secret in memory for `SOURCE_CACHE_TTL_MS` (default 5 s). Only active sources are cached, the tenant check still applies, and nothing decrypted is kept. Editing or revoking a source evicts it in the process that made the change immediately and on the others through the control bus; a lost bus message is bounded by the TTL, so **a revoked source can be accepted for at most the TTL after a lost message**. Set `SOURCE_CACHE_TTL_MS=0` to remove the window. Suspension, limits and quotas are enforced from the compiled policy and are not affected. See ADR-025.

## Replay protection (inbound)

- **Idempotency:** Redis `SET NX EX`, namespaced per tenant and source, with the database unique index as a durable backstop. A duplicate returns `200 duplicate` (ADR-010).
- **Stripe:** signatures older or newer than 5 minutes (`t=` timestamp) are rejected, which limits the window in which a captured, validly signed request could be replayed. GitHub, Shopify and generic payloads carry no signed timestamp, so idempotency is their replay control.
- **Operator replays** are authenticated (`operator` role), audited (a structured `audit: true` log line is written _before_ the durable writes, plus a `replay_records` row), and non-destructive to history.

## Rate limiting

Redis token buckets (atomic Lua, Redis server clock): `ingest:{tenant}` (the organization policy's `ingest.rate`, from `RATE_LIMIT_INGEST_*`), `delivery-org:{tenant}` (its `delivery.rate`), `delivery:{target}` and `admin:{principal}`. Exceeding the limit returns `429` with `Retry-After` for ingest and admin requests; for delivery, the job is deferred without consuming retry budget. **If Redis is down, the limiter fails open** with a `pulsehook_rate_limiter_degraded_total` metric. This is deliberate, because the same outage already fails ingestion closed (idempotency) and halts delivery (BullMQ).

## Client address behind proxies

The API sees the socket peer unless `TRUST_PROXY` names the hops in front of it (Express `trust proxy`; empty by default). Then `req.ip`, which sign-in throttling and audit entries use, is the last address in `X-Forwarded-For` that is not a trusted hop, so a client can only prepend entries, never replace the one the trusted proxy appended. `TRUST_PROXY=true` is refused, and so are unknown entries.

- **Consoles.** The operator console (and the customer console) pass the `X-Forwarded-For` chain they received to the API on every server-side call, keeping only address characters (at most 512).
- **Production.** The overlay trusts `uniquelocal`: the TLS proxy on the host and the console containers reach the API from private addresses. The TLS proxy must set the header from the connection rather than append to a client-supplied one; Caddy does by default.
- **Tests.** Unit tests for the setting and the forwarding helper; end to end, a spoofed header is ignored by default, the reported client is recorded with `TRUST_PROXY=loopback`, and a prepended address is not taken.

## Payload limits

- Webhook body: `MAX_PAYLOAD_BYTES` (default 1 MiB), enforced by the native ingress **from the declared `Content-Length` before any body byte is read**, and per chunk header for chunked bodies. The response is `413 PAYLOAD_TOO_LARGE` and the connection is closed. Tested in C++, over the addon, and end to end with a request whose body is never sent.
- Native body memory: every body byte is reserved in a 64 MiB process-wide budget before it is read; exhaustion → `503` (ADR-005).
- Management JSON: 256 KB.
- Downstream responses: `DELIVERY_MAX_RESPONSE_BYTES` (truncated). The status code drives delivery decisions; headers and body are additionally stored for **failed** attempts only, sanitized and truncated (see "Consumer response capture").
- Field-level limits: DTO validation with `whitelist` + `forbidNonWhitelisted`, bounded string lengths and array sizes, a page size of at most 200, `Idempotency-Key` of at most 256 characters, and at most 20 custom headers of at most 2 KB each.

## Log redaction

- Pino `redact` masks authorization and cookie headers, all provider signature headers, and any field named `secret`, `password`, `passwordHash`, `token`, `sessionToken`, `invitationToken`, `keyHash`, `apiKey`, `adminApiKey`, `encryptionKey`, `rawBody`, `payload`, `plaintext` or `responseBody`, both at the top of a log object and one level inside it. Deeper nesting is not redacted: the ESLint rule below is the control there.
- **Audit logs** record actor, action, resource, IP and small metadata. Before storage, the audit service drops secret-bearing keys at any depth and bounds strings, arrays and nesting (unit-tested), so key values, tokens, passwords and webhook bodies never reach the audit log.
- Code never logs bodies or headers, on either ingest path. The native path logs one completion line per request (method, route template, status, duration, backend, hand-off time). Destinations are logged as **origin only**, because paths and queries can carry tokens.
- **Metric cardinality:** all labels are bounded enums or route templates. The ingress adds `result` (4 values), `kind` (7 values) and `backend` (3 values); no tenant, source, event id or URL is ever a label.
- **Static check:** an ESLint `no-restricted-syntax` rule fails the build when a logger call passes an object property with one of those secret-like names, and `no-console` is enforced (it would bypass redaction).
- **Log injection:** logs are JSON-encoded. An inbound `X-Request-Id` is accepted only if it matches `[A-Za-z0-9._-]{1,128}`.
- **Tests:** unit tests prove redaction. The E2E suites (PostgreSQL and MongoDB) scan every log line from a full run and assert that the admin key, scoped key, encryption key, all generated signing secrets, a downstream auth header value and a payload marker never appear.

## Consumer response capture

For a failed delivery attempt the worker stores the consumer's response so tenants can debug it through `GET /api/v1/events/:eventId/attempts`. Successful attempts store none of it.

- **Fields:** `error_code` (`HTTP_<status>`, or the network or SSRF error code), `response_headers` (JSON) and `response_body` (text), plus `tenant_id`, on `delivery_attempts`.
- **Headers are sanitized before storage** by `sanitizeResponseHeaders` in `packages/security`: names are lower-cased, values of `set-cookie`, `authorization`, `proxy-authorization`, `www-authenticate`, `x-api-key` and anything whose name matches token, secret, signature, password, credential, api-key, session or auth become `[REDACTED]`, values are capped at 512 characters and at most 64 headers are kept.
- **Bodies are truncated to 4000 characters** (`truncateResponseBody`), with NUL bytes stripped. They are consumer-controlled text: only headers are redacted by name, so a consumer that echoes a secret in its error body would have it stored. Tenants who can read an event's attempts can read the body.
- **Access:** unchanged. The route is behind the global guard and the event's tenant check, so a foreign-tenant caller gets `404`. The body is never logged (`responseBody` stays in the log redaction list).
- **Tests:** unit tests for the sanitizer and truncator, the shared storage contract on PostgreSQL and MongoDB, and an E2E case that sends `set-cookie` and a token header and a 6000-character body and asserts the stored, redacted and truncated result.

## Delivery logs page

The console's **Logs** tab (`/org/<slug>/logs`, API `GET /api/v1/organizations/:org/delivery-logs`) lists every delivery attempt of an organization, newest first, and shows failed attempts' consumer responses. It reads only data the system already stores under "Consumer response capture"; it adds no collection.

- **What it shows:** time, outcome, HTTP status, latency, target, attempt number, replay flag, error code and event id for every attempt, plus the sanitized response headers and the response body of failed attempts. **Request payloads are never shown** (they stay encrypted at rest and behind the separate audited `events:payload` permission).
- **Read-time masking:** the API passes the stored body through `maskSecretsInText` (`packages/security`) before responding, on this page's route and on the per-event attempts route alike (one presenter serves both): bearer or basic credentials, JSON Web Tokens, prefixed API secrets (`sk_`, `phs_`, `ghp_` …) and any `key: value` or `key=value` pair whose key names a token, secret, password, signature, credential, api key, session or authorization become `[REDACTED]`. It is pattern-based and best effort. The body is still consumer-controlled text that could hold personal data the masking cannot recognise.
- **Access:** `events:read`, the permission the per-event attempts route already needs. Another organization gets `404`. A project-bound API key, or an `environmentId` filter, is confined to the targets of that project or environment (an attempt only knows its target). Rows written before tenant capture have no tenant and are not listed; the per-event view still shows them.
- **Rendering:** the body is rendered as escaped text in a `<pre>` (React escaping, no HTML), inside a collapsed `<details>` row, so consumer content can never execute in the console.
- **Personal-data position (GDPR-style processing):** PulseHook is the processor and the organization the controller. The page shows the controller's own data to the controller's own members, under the existing role check, so no new disclosure to a third party arises. Data minimisation holds: bodies exist for failed attempts only, are cut to 4000 characters, and are deleted with their event by the retention purge. The page states this to the user. Nothing here is a legal opinion; a deployment with special-category data should also review its own DPA and its consumers' error bodies.
- **Tests:** unit tests for the masker; the storage contract on PostgreSQL and MongoDB (tenant isolation, `failures` and `outcome` filters, target scoping, pagination); an E2E case asserting the masked body and headers, environment scoping, `404` for another organization and `400` for an unknown filter value.

## HTTP hardening

Helmet on the API, with a strict CSP everywhere except the Swagger UI route. CORS is disabled unless exact origins are configured. `x-powered-by` is removed. Swagger is off by default in production. The dashboard sets CSP (`connect-src 'self'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `nosniff` and `no-referrer`. Mutations go only through Next.js Server Actions, which check `Origin`, combined with the `SameSite=Strict` cookie for CSRF protection.

## Dependency and supply-chain security

- The lockfile is committed and CI installs with `--frozen-lockfile`.
- CI runs `pnpm audit --prod --audit-level critical` (blocking).
- At the time of writing, the production dependency tree has **0 critical / 0 high** advisories. This was reached by upgrading Next.js 14 → 15.5 (a critical RCE with no 14.x fix) and by same-major pnpm `overrides` for transitive advisories (`multer`, `js-yaml`, `lodash`, `postcss`). 6 moderate and 1 low advisories remain in transitive dependencies; revisit on upgrade.
- Test-only tooling (Testcontainers and its `undici@5`) lives in devDependencies and is never shipped.
- Actions are pinned to maintained major versions (`actions/*@v4`, `pnpm/action-setup@v4`, `docker/setup-buildx-action@v3`, `dtolnay/rust-toolchain`, `Swatinem/rust-cache@v2`). Pin to commit SHAs if your policy requires it.
- The Rust crate uses the audited RustCrypto `hmac`/`sha2` crates. `cargo clippy -D warnings` runs in CI.
- C++ dependencies (llhttp 9.4.3, simdjson 3.13.0, liburing 2.14, doctest 2.5.3) are fetched by **URL + SHA-256**. A hash mismatch fails the build. node-addon-api is a build-time dependency from the lockfile.
- Both native binaries are always compiled from source, in CI and in the image build, and never committed.

## Container security

- Images use `node:22-bookworm-slim` and **run as the non-root `node` user**.
- Only the api container gets a non-default seccomp profile (Docker default + io_uring); see _Native ingress_ above. Worker, dashboard and datastores keep Docker's default profile.
- Multi-stage builds: the Rust toolchain, compilers and dev dependencies stay in the build stage, and runtime images contain only `pnpm deploy --prod` output.
- Lifecycle scripts are disabled when assembling production trees. Compose runs `init: true` (signal forwarding and zombie reaping) with memory limits.
- Datastores sit on an internal-only network and publish no ports.
  - Exception, opt-in and for local development only: `docker-compose.inspect.yml` publishes PostgreSQL, Redis and MongoDB on `127.0.0.1`, so tools on the same machine can inspect them.
  - It attaches them to a separate network with IP masquerading disabled, so they still have no egress (verified: an outbound request from the postgres container fails).
  - Redis has no password, so while the file is in use any local process can read and change the queue. Never use it on a shared or production host.
- Redis uses `noeviction`, so queue keys are never evicted.

## Threat model

| Attacker goal                                     | Controls                                                                                                                                                                                             | Evidence                                                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **Replay webhook requests**                       | Signature over raw body; idempotency (Redis + DB unique index); Stripe timestamp tolerance                                                                                                           | E2E duplicate + 10 concurrent duplicates; Stripe tolerance unit test                              |
| **Forge webhooks**                                | HMAC-SHA256 constant-time verification (Rust `verify_slice`); per-source secrets                                                                                                                     | E2E malformed signature → 401, nothing persisted                                                  |
| **Force internal network access (SSRF)**          | ADR-007 policy, DNS validation of all answers, IP pinning, operator allowlist                                                                                                                        | SSRF unit + socket + E2E suites                                                                   |
| **Leak cloud metadata credentials**               | Hard-block of metadata/link-local in every encoding, even with allowlists or dev flags                                                                                                               | Unit tests; E2E direct and redirect-based attempts dead-lettered, no request made                 |
| **Abuse redirect handling**                       | Manual redirects, full re-validation per hop, `DELIVERY_MAX_REDIRECTS`, redirect-stage metric; no target credentials to another origin; `303` and `301`/`302` after `POST` become a body-less `GET`  | E2E redirect → metadata; loop bound test; real-socket tests of what each hop carries              |
| **Bypass idempotency**                            | Verify-before-acquire; atomic `SET NX`; DB unique backstop; key hashed + namespaced; header key length bound                                                                                         | Concurrency tests (Redis + E2E)                                                                   |
| **Exhaust workers**                               | Per-target delivery rate limit; circuit breaker; one deadline per delivery across every hop, bounded redirects and response size; bounded retries → DLQ; BullMQ lock sized to the worst-case attempt | Breaker E2E (target stops being called), timeout E2E, slow-drip and redirect-chain deadline tests |
| **Exhaust Redis**                                 | Idempotency keys bounded (hashed, TTL); rate-limit and breaker keys expire; job retention limits; `maxmemory` + `noeviction` (writes fail loudly instead of silently losing jobs)                    | Config; ops runbook                                                                               |
| **Flood the queue**                               | Per-tenant ingest token bucket (429 + `Retry-After`); payload size limit; queue-depth metric and dashboard                                                                                           | Rate-limit integration tests                                                                      |
| **Payload size exhaustion**                       | Content-Length checked before the body is read (413); per-chunk bounds; native memory budget (503); response caps                                                                                    | C++ + addon + E2E 413; budget tests                                                               |
| **HTTP request smuggling / desync**               | Strict llhttp, TE+CL/duplicate CL/repeated TE/non-chunked TE rejected, close after any framing error, no pipelined concurrency                                                                       | Parser smuggling suite; libFuzzer framing invariants (CI); E2E TE+CL over raw TCP                 |
| **Slowloris / connection exhaustion**             | Header and body timeouts (408), idle timeout, max connections, requests per connection                                                                                                               | Real-socket timeout tests on both backends                                                        |
| **Memory corruption in native code**              | RAII ownership, `-Werror`, ASan+UBSan+TSan in CI, libFuzzer in CI, mutation test, completion-driven frees                                                                                            | Sanitizer runs (52 cases, 3 921 assertions); libFuzzer                                            |
| **Exploit the kernel through io_uring**           | io_uring opened only for the api container; builtin seccomp (epoll) available and recommended for hardened hosts; backend exported as a metric                                                       | Compose runs with both profiles                                                                   |
| **Log injection / log-based leakage**             | Structured JSON; request-id charset validation; redaction; lint rule; E2E secret scan                                                                                                                | Observability + E2E tests                                                                         |
| **Cross-tenant data access**                      | Scoped keys; 404 on foreign resources; tenant filter on SSE fan-out                                                                                                                                  | E2E tenant isolation                                                                              |
| **Steal operator credentials from the browser**   | BFF with sealed httpOnly cookie; CSP; no key or ticket in client JS                                                                                                                                  | Dashboard seal tests; design                                                                      |
| **Tamper with stored data**                       | GCM authentication on every decrypt; DLQ instead of delivery                                                                                                                                         | E2E tampering                                                                                     |
| **Escalate inside an organization**               | One permission table; owner-only owner changes; last-owner protection; API keys ≤ creator and never key/member management                                                                            | E2E developer/analyst/owner cases; unit permission table                                          |
| **Guess or stuff passwords**                      | Per-IP and per-email throttle; uniform errors and timing (dummy hash); scrypt; failures audited                                                                                                      | E2E throttle (401×3 then 429×2) and uniform error                                                 |
| **Cross-tenant access through the control plane** | Organization from the URL checked against memberships; 404 for foreign resources; replay targets confined to the event's environment                                                                 | E2E tenant-isolation group; dashboard E2E foreign organization and event 404                      |

## Known limitations

- The native ingress speaks **plain HTTP/1.1**. TLS is terminated upstream (load balancer or ingress controller), and HTTP/2 is out of scope.
- The ingress runs **in the API process**, so a crash in native code takes down the API. This is mitigated by sanitizers, tests and the narrow surface, but it is not isolated in a separate process.
- Fuzzing is **time-boxed**: 4 minutes per target per CI run plus a 30-minute nightly run, both continuing from the shared corpus. There is no continuous fuzzing service such as OSS-Fuzz (which needs a public project).
- For a message with several framing defects, which status rejects it can depend on TCP segmentation (for example `414` versus `400`), because llhttp reports a URL or header only when it ends or the read buffer does. Whether a message is accepted never depends on segmentation; the fuzzer checks exactly that.

- Provider signature schemes without signed timestamps (GitHub, Shopify, generic) rely on idempotency, not freshness, for replay protection.
- A target that answers `307` or `308` with a `Location` on **another origin** receives the event payload there, with PulseHook's own headers but not the target's credentials. The destination is still validated on every hop. Whether to follow redirects at all is not yet a per-target setting; a consumer that must never see its payloads leave its origin should not redirect.
- Key material is supplied by environment variable or, preferably, by file (`<NAME>_FILE`, below). There is no in-process KMS SDK: a secret manager or KMS is integrated by an agent or CSI driver that writes the decrypted key to a file, so no provider code runs inside the gateway. Keys are still held in process memory once loaded.
