# PulseHook

**A self-hosted webhook gateway.** PulseHook receives the webhooks that Stripe, GitHub, Shopify or any HMAC-signing provider sends you, checks that they are genuine, stores them safely, and delivers them to your own services, even when those services are slow, down or being deployed.

Point your providers at PulseHook instead of at your application, and you get:

- **No lost webhooks.** A webhook is stored durably before the provider gets its `202`. If your service is down, PulseHook keeps retrying with backoff, and anything that still fails lands in a dead-letter queue you can replay with one click.
- **No forged or duplicated work.** Signatures are verified before anything is stored, and a provider's retries of the same event are recognised and acknowledged instead of being delivered twice.
- **Protection for your services.** Per-target rate limits and circuit breakers stop a burst or an outage from turning into a pile-up, and every outbound request is checked against SSRF so a webhook target can never reach your internal network or cloud metadata.
- **Data you can trust at rest.** Payloads, signing secrets and target credentials are encrypted with AES-256-GCM, with key rotation, and never written to logs.
- **Visibility.** A dashboard with a live event feed, every delivery attempt, replay and system health, plus Prometheus metrics, ready-made alert rules and a Grafana dashboard.

---

## Features

| Area            | What you get                                                                                                                                                                                                                                                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Trust**       | Signature verification for Stripe (with a replay window), GitHub, Shopify and generic HMAC, compared in constant time. Strict HTTP parsing rejects malformed, oversized and request-smuggling attempts before they reach application code.                                                          |
| **Reliability** | The event and its outbox rows are written in one database transaction. Deduplication by provider event id. Retries with exponential backoff and jitter, per-target circuit breakers and rate limits, a dead-letter queue, and replay that keeps the full history.                                   |
| **Security**    | AES-256-GCM encryption at rest with key rotation by key id. SSRF protection that validates every DNS answer and redirect and pins the connection to the checked address. Redacted structured logs. Scoped API keys with roles, and tenant isolation.                                                |
| **Performance** | A C++ ingress (io_uring, with an epoll fallback) parses HTTP and validates JSON off the JavaScript thread, and Rust computes HMACs off the event loop. What each layer costs is measured: [`docs/performance.md`](docs/performance.md).                                                             |
| **Operations**  | PostgreSQL or MongoDB, chosen by `DATABASE_URL`. Docker Compose for local use and a production overlay with a TLS proxy example. Health and readiness probes, Prometheus metrics, alert rules with tests, a Grafana dashboard, a backup script with a restore check that decrypts, and a load test. |

## Quick start

You need Docker with Compose v2, `openssl`, `curl` and `jq`. The native modules are compiled inside the images.

```bash
./scripts/generate-dev-env.sh      # once: random secrets into .env (keep it as long as the Docker volumes exist)
docker compose up -d --build       # first build takes a few minutes
docker compose ps                  # wait until the services show "healthy" (migrate "Exited (0)")
curl -s localhost:3000/ready       # {"status":"ready",...}
```

The stack always uses ports 3000, 8080 and 3001. Run one PulseHook stack at a time: stop another one first with `docker compose down` in its folder.

Then send a first signed webhook. This creates a tenant, a source and a target (the demo echo consumer), and posts to the ingress:

```bash
KEY=$(grep ADMIN_API_KEY .env | cut -d= -f2)
T=$(curl -s -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
      -d '{"name":"acme"}' localhost:3000/api/v1/tenants | jq -r .id)
SRC=$(curl -s -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
      -d '{"provider":"generic","name":"demo"}' localhost:3000/api/v1/tenants/$T/sources)
S=$(echo "$SRC" | jq -r .id); SECRET=$(echo "$SRC" | jq -r .signingSecret)   # the secret is shown once
curl -s -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
     -d '{"name":"echo","destinationUrl":"http://172.29.0.100:8080/ok"}' localhost:3000/api/v1/tenants/$T/targets
BODY='{"order":1}'
SIG=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $2}')
curl -i -H 'content-type: application/json' -H "x-pulsehook-signature: sha256=$SIG" \
     -H 'x-pulsehook-event-id: order-1' -d "$BODY" "localhost:8080/api/v1/webhooks/ingest/$T?source=$S"
```

- **Dashboard:** http://localhost:3001. Sign in with the `ADMIN_API_KEY` from `.env`, and open it as `localhost`, not by LAN address.
- **Management API:** http://localhost:3000, with Swagger at `/api/v1/docs`.
- **Check the whole stack:** `node scripts/verify-stack.mjs` runs 24 end-to-end checks against it.

Stopping, resetting, inspecting the databases and running the processes outside Docker are covered in [`docs/operations.md`](docs/operations.md).

## How it works

```text
 Provider ──signed POST──▶ :8080  C++ ingress: HTTP framing, limits, JSON validation
                                    │
                                    ▼
                            verify signature (Rust) → deduplicate (Redis) → encrypt
                                    │
                                    ▼
                            one transaction: event + outbox ──▶ PostgreSQL or MongoDB
                                    │                          ◀── 202 Accepted
                                    ▼
                            queue (Redis, BullMQ) ──▶ worker: rate limit → circuit breaker
                                                       → decrypt → SSRF check, pinned IP
                                                              │
                                                              ▼
                                                      your service (HTTPS)
                                                      retries · dead-letter queue · replay
```

The API process hosts the C++ ingress on port 8080 for webhooks, and the management API, server-sent events, health and metrics on port 3000. Workers scale horizontally and share rate limits, circuit breakers and the queue through Redis. The design and its decisions are in [`docs/architecture.md`](docs/architecture.md); a step-by-step walk through one webhook is in [`docs/execution-flow.md`](docs/execution-flow.md).

## Guarantees and limits

- **At-least-once delivery.** PulseHook does not claim exactly-once. Every delivery carries `Idempotency-Key: <eventId>`, so your service can deduplicate.
- **TLS terminates in front of PulseHook.** The ingress speaks HTTP/1.1; put a TLS proxy in front (an example is in `deploy/`).
- **The C++ ingress is Linux-only.** Elsewhere the API runs with `INGRESS_MODE=node`. It runs inside the API process, so run at least two API replicas.
- **Replay freshness** is checked for Stripe, which signs a timestamp; other providers rely on deduplication.
- **Encryption keys** come from the environment or from files; there is no built-in KMS integration.

## Documentation

| Guide                                                  | What it covers                                                                           |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| [Getting started](docs/getting-started.md)             | From a running stack to a webhook delivered, retried and replayed                        |
| [Operations](docs/operations.md)                       | Running the stack, configuration, scaling, DLQ, key rotation, backups, incidents         |
| [Security](docs/security.md)                           | Threat model, authentication, SSRF, encryption, ingress limits, logging                  |
| [Architecture](docs/architecture.md)                   | Components, data flow and the architecture decision records                              |
| [Execution flow](docs/execution-flow.md)               | One webhook from the socket to the downstream service                                    |
| [Performance](docs/performance.md)                     | Benchmarks of each layer, and the load test for sizing a deployment                      |
| [Testing](docs/testing.md)                             | Unit, integration, end-to-end, sanitizer and fuzz suites, and how to run them            |
| [Implementation status](docs/implementation-status.md) | What is built and verified                                                               |
| [`.env.example`](.env.example)                         | Every setting, grouped and explained; invalid or unsafe values stop the process at start |

## Contributing and security

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) (commits are signed off under the Developer Certificate of Origin). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Licence

PulseHook is licensed under the [Apache License, Version 2.0](LICENSE). Third-party components and their licences are listed in [NOTICE](NOTICE).
