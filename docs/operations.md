# PulseHook Operations Guide

## Components

| Service                   | Image target | Scales                                                                                                                                  | State                                                                                                               |
| ------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `api`                     | `api`        | Horizontally, stateless (behind a load balancer). Ports: **8080** webhook ingress (C++ addon), **3000** management API                  | none (DB + Redis)                                                                                                   |
| `worker`                  | `worker`     | Horizontally; replicas share the `event.outbox-publish` job and the scheduled jobs an edition registers (one run per tick cluster-wide) | none (DB + Redis)                                                                                                   |
| `dashboard`               | `dashboard`  | Horizontally, stateless                                                                                                                 | encrypted session cookie only                                                                                       |
| `migrate`                 | `migrate`    | One-shot job per deploy                                                                                                                 | —                                                                                                                   |
| PostgreSQL **or** MongoDB | —            | Per your DB platform                                                                                                                    | events, outbox, attempts, DLQ, sources, targets; tenants, projects, environments, API keys, audit log               |
| Redis                     | —            | Single primary (Sentinel/managed HA recommended)                                                                                        | BullMQ queues, idempotency, rate limits, breakers, pub/sub; organization policies, delivery leases, the control bus |
| Elasticsearch             | —            | Optional                                                                                                                                | log search                                                                                                          |

## Startup sequence

1. **Datastores** become healthy (compose health checks; in Kubernetes use readiness probes).
2. **`migrate`** runs `prisma migrate deploy` (PostgreSQL mode). MongoDB needs no migration job: collections and indexes are created idempotently when the adapter connects.
3. **`api`** and **`worker`** start. Each validates configuration first and exits with code `78` and an issue list on invalid config. They then connect to the database with bounded exponential backoff (10 attempts, up to 10s apart). Redis reconnects automatically with bounded backoff. `depends_on` ordering in compose is only a convenience; the processes do not rely on it. An extension can seed its own data when the API first starts; the open build seeds nothing.
4. **`dashboard`** starts; it needs only `PULSEHOOK_API_URL` and `DASHBOARD_SESSION_SECRET`. It is the operator console: sign in with `ADMIN_API_KEY`, a scoped operator key, or a customer API key (`phk_…`, which opens its own organization).

The native ingress starts when the Nest application finishes bootstrapping. Before that, port 8080 refuses connections. It logs `native ingress listening` with the selected backend and, when io_uring was refused, the errno (`ioUringErrno`: 1 = EPERM from seccomp, 38 = ENOSYS from an old kernel).

Probes:

- API: `GET /health` (liveness, no dependency checks), `GET /ready` (checks DB and Redis, `503` until both answer), `GET /metrics`. All on port 3000.
- Ingress: `GET /healthz` on port 8080. It is answered by C++ without touching JavaScript and returns `{"status":"ok","backend":"io_uring|epoll"}`. Use it as the load balancer health check for the webhook port.
- Worker: health server on `WORKER_HEALTH_PORT` (9464) with `/health`, `/ready` (DB, Redis, BullMQ worker running, not shutting down) and `/metrics`.
- Dashboard: `GET /healthz`.
- Elasticsearch never affects readiness.

## Run the local stack

Requirements: Docker with Compose v2 and `openssl` (plus `curl` and `jq` for the checks). Both native modules are compiled inside the images, so nothing else is needed on the host.

1. **Create `.env`** (once):

   ```bash
   ./scripts/generate-dev-env.sh      # random secrets, mode 600, gitignored; re-running keeps an existing .env
   ```

   **Keep this file for as long as the Docker volumes exist.** PostgreSQL takes its password from `.env` only when its volume is first created, and stored data is encrypted with `ENCRYPTION_KEY_CURRENT`. Deleting or regenerating `.env` therefore breaks the stack; use "Start over from nothing" below instead.

2. **Build and start everything:**

   ```bash
   docker compose up -d --build       # postgres, mongo, redis, elasticsearch, migrate, api, worker, dashboard, echo
   ```

   The first build compiles the C++ and Rust addons and takes several minutes. Start order: datastores → `migrate` (a one-shot job) → `api` and `worker` → `dashboard`.

3. **Check that it is up:**

   ```bash
   docker compose ps                  # every service "Up … (healthy)"; migrate "Exited (0)"
   curl -s localhost:3000/ready       # {"status":"ready","checks":{"database":true,"redis":true}}
   curl -s localhost:8080/healthz     # {"status":"ok","backend":"io_uring"} (or "epoll")
   node scripts/verify-stack.mjs      # optional: 24 end-to-end checks against the running stack
   ```

4. **Use it:**
   - Webhook ingress (C++): http://localhost:8080. The quick start in the code repo's `README.md` sends a first signed webhook.
   - Management API: http://localhost:3000 (Swagger at `/api/v1/docs`).
   - Dashboard: http://localhost:3001. Sign in with `ADMIN_API_KEY` from `.env` (`grep ADMIN_API_KEY .env | cut -d= -f2`). Open it as `localhost` (or `127.0.0.1`), not by LAN address or host name: the session cookie is `Secure`, and browsers accept that over plain HTTP only on loopback.
   - Kibana (optional): `docker compose --profile kibana up -d kibana` → http://localhost:5601.
   - The api container runs io_uring through a custom seccomp profile (`docker/seccomp-io-uring.json`). `API_SECCOMP_PROFILE=builtin docker compose up -d` keeps Docker's default profile; the ingress then falls back to epoll.

`docker compose up -d` is always safe to re-run: it starts whatever is not running and leaves the rest alone. After pulling or changing code, `docker compose up -d --build` rebuilds the changed images, re-runs `migrate` and recreates only what changed.

### Start over from nothing

The stack has three parts, and each command removes more of them:

- **Containers:** the running processes (postgres, redis, api, worker, dashboard, …). They are disposable.
- **Volumes:** the data (`pulsehook_pgdata`, `pulsehook_redisdata`, `pulsehook_mongodata`, `pulsehook_esdata`). They survive container removal.
- **`.env`:** the secrets the data was created with (database password, encryption key, admin key).

| Command                  | Processes | Containers | Data (volumes) | `.env` |
| ------------------------ | --------- | ---------- | -------------- | ------ |
| `docker compose stop`    | stopped   | kept       | kept           | kept   |
| `docker compose down`    | stopped   | removed    | kept           | kept   |
| `docker compose down -v` | stopped   | removed    | **deleted**    | kept   |

To start over, run these four steps in this order:

```bash
docker compose down -v            # 1. stop and remove every container, delete all data
rm .env                           # 2. drop the old secrets; no data uses them any more
./scripts/generate-dev-env.sh     # 3. new secrets for the new, empty volumes
docker compose up -d --build      # 4. rebuild the images from the current code and start
```

- Step 1 must run while `.env` still exists: without it, compose can't read `docker-compose.yml` and refuses every command, `down` included.
- Step 3 refuses while old volumes exist, because new secrets wouldn't match them.
- Started Kibana? Add `--profile kibana` to `stop` / `down`.

## Stop, start and restart the local stack

Run these in the code repo root (`~/Documents/Projects/PulseHook`), next to `docker-compose.yml` and `.env`. Compose reads `.env` from there, including a `COMPOSE_FILE=docker-compose.yml:docker-compose.inspect.yml` line if you turned the inspect overlay on, so the same short commands cover it.

| To …                                                           | Run                                 |
| -------------------------------------------------------------- | ----------------------------------- |
| stop every service (containers and data kept)                  | `docker compose stop`               |
| start them again                                               | `docker compose start`              |
| restart every service                                          | `docker compose restart`            |
| restart one service                                            | `docker compose restart api`        |
| apply edits to `.env` or `docker-compose.yml`                  | `docker compose up -d`              |
| rebuild the images after code changes and restart what changed | `docker compose up -d --build`      |
| remove the containers (data kept)                              | `docker compose down`               |
| see what is running                                            | `docker compose ps -a`              |
| follow the logs                                                | `docker compose logs -f api worker` |

From any other directory, name the project instead: `docker compose -p pulsehook stop`, `docker compose -p pulsehook start`, `docker compose -p pulsehook restart`. With no compose file in the current directory, compose finds the containers by their project label, so this form also reaches a running Kibana.

What to expect (checked on a throwaway copy of the stack, 2026-09-20):

- **`stop`** took under a second on an idle stack. The `worker` gets up to 45 s (`stop_grace_period`) to finish in-flight deliveries.
- **`start`** starts the services in `depends_on` order and waits for the health checks: PostgreSQL and Redis, then `migrate`, then `api` and `worker` (about 15 s). `migrate` runs again and finds nothing to apply.
- **`restart`** restarts every container at once, `migrate` included, and returns immediately; the stack was healthy again about 10 s later. It reuses the existing containers, so it does **not** pick up changes to `.env`, `docker-compose.yml` or rebuilt images. Use `docker compose up -d` for those, with `--build` after code changes.
- **Kibana** runs under the `kibana` profile. From the repo root, `stop`, `restart` and `down` leave it running unless you add `--profile kibana` (for example `docker compose --profile kibana stop`).
- A stack stopped with `stop` stays down across reboots until `start` or `up -d` (see "Restarts" below).
- **`docker compose down -v` deletes the volumes and every row, job and log in them.** It is only for starting over; see "Start over from nothing" above and "`.env` and the Docker volumes belong together" below.

## Local stack lifecycle and troubleshooting

The step-by-step local start is "Run the local stack" above. These are the rules behind it.

**`.env` and the Docker volumes belong together.**

- `scripts/generate-dev-env.sh` writes `.env` once and keeps an existing one on re-runs.
- It refuses to write a new `.env` while this compose project's volumes still exist, and prints the cleanup commands instead:
  - PostgreSQL applies `POSTGRES_PASSWORD` only when it initialises an empty volume, and ignores it afterwards;
  - payloads, source secrets and target headers are encrypted with `ENCRYPTION_KEY_CURRENT`, so rows written under a lost key can't be decrypted.
- A reset therefore runs `docker compose down -v` **before** `rm .env`. Without `.env`, compose can't interpolate the file's required variables and refuses every command, `down` included.

**Restarts.**

- Every long-running service (datastores, `api`, `worker`, `dashboard`, `echo`) has `restart: unless-stopped`. After a crash Docker restarts the container; a killed api node process came back healthy on its own (verified 2026-09-19).
- After a reboot, dockerd starts those containers itself, provided the Docker service is enabled at boot (`systemctl is-enabled docker` prints `enabled`; otherwise `sudo systemctl enable --now docker`). Compose's `depends_on` ordering isn't applied then. That is fine, because the api and worker retry the database and Redis (see "Startup sequence").
- `docker compose stop` counts as a manual stop, so those containers stay down across reboots until `docker compose start` or `docker compose up -d`.

**Inspecting the datastores.**

- `docker compose exec postgres psql -U pulsehook -d pulsehook` and `docker compose exec redis redis-cli` work with no changes.
- The opt-in `docker-compose.inspect.yml` publishes PostgreSQL, Redis and MongoDB on `127.0.0.1` for tools on the same machine. The host ports are set by `POSTGRES_HOST_PORT`, `REDIS_HOST_PORT` and `MONGO_HOST_PORT`, defaulting to 5432, 6379 and 27017. MongoDB has no auth configured in compose, so connect Compass with `mongodb://127.0.0.1:27017/pulsehook?directConnection=true` (the `directConnection=true` param is required because it's a single-node replica set, `rs0`).
  - It attaches them to a separate network with IP masquerading disabled, so they still have no egress.
  - It is for local development only (Redis has no password).
  - Usage, connection details and a map of the tables and keys are in "Look inside PostgreSQL and Redis" below.

**Troubleshooting.**

| Symptom                                                                                                                                       | Cause                                                                                               | Fix                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `migrate` is `Exited (1)`; `api`, `worker` and `dashboard` stay `Created`; `docker compose logs migrate` shows `P1000: Authentication failed` | `.env` was regenerated while the `pgdata` volume was kept, so PostgreSQL still has the old password | Restore the old `.env`, or reset (`docker compose down -v`, then a new `.env`). To keep the rows, give the database the password from `.env` with `ALTER USER pulsehook PASSWORD '…'` (`docker compose exec postgres psql -U pulsehook -d pulsehook`), then `docker compose up -d`. Rows encrypted with the old key stay unreadable. |
| `required variable POSTGRES_PASSWORD is missing a value` (or another `… must be set`)                                                         | No `.env` in the repo root                                                                          | `./scripts/generate-dev-env.sh`. If old volumes exist it refuses and prints the cleanup commands.                                                                                                                                                                                                                                    |
| `api` or `worker` keeps restarting with exit code `78`                                                                                        | Invalid or production-unsafe configuration                                                          | `docker compose logs api` lists the issues; values are never printed.                                                                                                                                                                                                                                                                |
| `port is already allocated` for 3000, 8080 or 3001                                                                                            | Another process owns the host port                                                                  | Stop it, or move the host ports with `API_PORT`, `INGRESS_PORT` and `DASHBOARD_PORT` in `.env`.                                                                                                                                                                                                                                      |
| `GET :8080/healthz` reports `"backend":"epoll"`                                                                                               | io_uring refused: `ioUringErrno` 1 = seccomp, 38 = kernel                                           | Expected with `API_SECCOMP_PROFILE=builtin`. Otherwise check that `docker/seccomp-io-uring.json` is applied and the kernel is ≥ 5.19.                                                                                                                                                                                                |
| Dashboard sign-in loops back to the login page                                                                                                | Opened by LAN address or host name: the browser drops the `Secure` session cookie over plain HTTP   | Open http://localhost:3001.                                                                                                                                                                                                                                                                                                          |
| Webhooks answer `429` under load                                                                                                              | Per-tenant ingest rate limit (`RATE_LIMIT_EXCEEDED`)                                                | Raise `RATE_LIMIT_INGEST_*` in `.env`.                                                                                                                                                                                                                                                                                               |

## Look inside PostgreSQL and Redis

Compose keeps PostgreSQL and Redis on an internal Docker network with no port on the host. There are two ways in.

**1. The clients inside the containers.** Nothing to install:

```bash
docker compose exec postgres psql -U pulsehook -d pulsehook    # SQL shell: \dt lists tables, \d events shows columns, \q quits
docker compose exec redis redis-cli                            # Redis shell: KEYS * (fine locally), TYPE / GET / HGETALL / TTL <key>
docker compose exec mongo mongosh pulsehook                    # MongoDB mode only
```

One-off commands work too, for example `docker compose exec postgres psql -U pulsehook -d pulsehook -c 'select status, count(*) from events group by status'`.

**2. Tools on the host** (DBeaver, TablePlus, RedisInsight, Prisma Studio), through `docker-compose.inspect.yml`:

```bash
docker compose -f docker-compose.yml -f docker-compose.inspect.yml up -d
```

- **Keep it on** for every later command: add `COMPOSE_FILE=docker-compose.yml:docker-compose.inspect.yml` to `.env`. A plain `docker compose up -d` without it recreates postgres and redis without the ports; the data stays.
- **PostgreSQL:** host `127.0.0.1`, port `5432`, database `pulsehook`, user `pulsehook`, password `POSTGRES_PASSWORD` from `.env`. **Redis:** `127.0.0.1:6379`, no password.
- **Prisma Studio**, a table browser installed by `pnpm install`:

  ```bash
  DATABASE_URL="postgresql://pulsehook:$(grep '^POSTGRES_PASSWORD=' .env | cut -d= -f2-)@127.0.0.1:5432/pulsehook" \
    pnpm --filter @pulsehook/storage exec prisma studio --schema ../../prisma/postgres/schema.prisma   # http://localhost:5555
  ```

**What you will find.** A webhook first becomes an `events` row plus one `outbox_records` row per target, written in one transaction. The outbox row turns into a BullMQ job in Redis; the worker delivers it and records a `delivery_attempts` row.

| Where                                            | What it holds                                                                                                              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `events`                                         | One row per accepted webhook. `status`: `received` → `queued` → `delivering` → `delivered` (or `failed`, `dead_lettered`). |
| `outbox_records`                                 | One row per event and target: `pending` until queued, then `published`.                                                    |
| `delivery_attempts`                              | One row per HTTP attempt: `http_status`, `outcome`, `latency_ms`.                                                          |
| `dead_letter_events`                             | Deliveries that gave up, with `reason`.                                                                                    |
| `tenants`, `webhook_sources`, `delivery_targets` | Configuration.                                                                                                             |
| Redis `bull:pulsehook-delivery:*`                | The delivery queue. Job data holds ids only, never payloads.                                                               |
| Redis `bull:pulsehook-maintenance:*`             | The `event.outbox-publish` recovery job.                                                                                   |
| Redis `pulsehook:idempotency:*`                  | One string per tenant and provider event id, expiring after 24 h (`TTL <key>` shows the seconds left).                     |
| Redis `pulsehook:circuit:*`                      | Circuit-breaker state per target, a hash (`HGETALL <key>`).                                                                |
| Redis `pulsehook:ratelimit:*`                    | Rate-limit buckets; they expire quickly.                                                                                   |

Payloads (`payload_ciphertext`), source secrets and target headers are encrypted (AES-256-GCM), so the database shows ciphertext only. An admin can read one payload through the audit-logged API: `curl -s -H "authorization: Bearer $KEY" localhost:3000/api/v1/events/<eventId>/payload | jq -r .bodyBase64 | base64 -d`. What the demo consumer received: `docker compose exec echo wget -qO- http://127.0.0.1:8080/received`.

## Run the processes on the host

Host builds are for tests, lint and native-module work. They don't run the stack: the processes don't read `.env`, and compose keeps PostgreSQL and Redis on an internal network. To see a code change running, rebuild its image with `docker compose up -d --build api worker`. Don't copy `.env.example` over the `.env` the stack uses.

Requirements: Node 22 (`.nvmrc`), pnpm 9 (`corepack enable`), Rust stable, and on Linux a C++20 compiler, CMake ≥ 3.24 and Ninja (`./scripts/bootstrap-native-toolchain.sh` installs CMake and Ninja into `.tools/` without root). The C++ ingress is Linux-only; elsewhere, run the API with `INGRESS_MODE=node`.

```bash
pnpm install && pnpm build
pnpm --filter @pulsehook/api build && node apps/api/dist/main.js         # api: ingress :8080, management :3000
pnpm --filter @pulsehook/worker build && node apps/worker/dist/main.js   # worker: health and metrics on WORKER_HEALTH_PORT (9464)
PULSEHOOK_API_URL=http://localhost:3000 DASHBOARD_SESSION_SECRET=$(openssl rand -base64 32) \
  pnpm --filter @pulsehook/dashboard dev                                  # dashboard: http://localhost:3001
```

- **Configuration.** Every variable is documented in `.env.example`. Required: `DATABASE_URL`, `REDIS_URL`, `ADMIN_API_KEY` (≥ 32 characters), `ENCRYPTION_KEY_ID_CURRENT`, `ENCRYPTION_KEY_CURRENT` (base64, 32 bytes); the dashboard needs `PULSEHOOK_API_URL` and `DASHBOARD_SESSION_SECRET`. Export them in the shell, and make PostgreSQL and Redis reachable from the host.
- **Endpoints.** `POST /api/v1/webhooks/ingest/:tenantId?source=<sourceId>` on the ingress port (8080; on 3000 with `INGRESS_MODE=node`): public, signature-authenticated, `application/json`, `application/*+json` or `application/x-www-form-urlencoded`. `/api/v1/tenants|targets|events|dlq`: the bearer-authenticated management API. `GET /api/v1/stream`: SSE with a ticket. `/health`, `/ready`, `/metrics` on 3000; `/healthz` on 8080.
- **Native modules alone:** `pnpm --filter @pulsehook/crypto-rust build` (napi-rs) and `pnpm --filter @pulsehook/ingress-cpp build` (cmake-js; llhttp, simdjson and liburing pinned by SHA-256). Details are in each package's `README.md`; tests are in the Testing guide.

## Migrations and rollback

- Migrations live in `prisma/postgres/migrations` and are applied with `prisma migrate deploy` (the `migrate` image or `pnpm --filter @pulsehook/storage prisma:migrate:deploy`).
- To create a new migration in development: `pnpm --filter @pulsehook/storage prisma:migrate:dev --name <change>` against a disposable database.
- The history starts with one initial migration, `20261006120000_init`, which creates the gateway's tables only. It replaced the pre-release history: a database created from that history can't be migrated; recreate it (`docker compose down -v`).
- **Write migrations to be backward compatible** (expand → deploy → contract) so old and new API/worker versions can run side by side during a rolling deploy. For example, a new column gets a default or stays nullable, so older workers keep working.
- **Extensions** keep their own tables in their own PostgreSQL schema, with their own migration history, applied after the gateway's. Nothing in the gateway's schema refers to them.
- **By hand:** compose's one-shot `migrate` service applies pending migrations on every `docker compose up`; `docker compose run --rm migrate` runs it again (it prints `No pending migrations to apply.` when there is nothing to do). Against a PostgreSQL the host can reach, run `DATABASE_URL='postgresql://<user>:<password>@<host>:5432/<database>' pnpm --filter @pulsehook/storage prisma:migrate:deploy`. That fails against the compose database (`P1001: Can't reach database server`), which has no published port.
- **Rollback:** roll back the application image first. Prisma Migrate has no automatic down-migrations, so a schema rollback is a new forward migration. Test it before deploying.

## Native ingress configuration

| Variable                                                                            | Default            | Meaning                                                                                                                                           |
| ----------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INGRESS_MODE`                                                                      | `native`           | `native`: the C++ addon owns the webhook port and the Express ingest route is not mounted. `node`: Express only, for platforms without the addon. |
| `INGRESS_HOST` / `INGRESS_PORT`                                                     | `0.0.0.0` / `8080` | Webhook listener; must differ from `PORT`.                                                                                                        |
| `INGRESS_THREADS`                                                                   | `1`                | Event-loop threads (`SO_REUSEPORT`). Raise for large JSON bodies; see `docs/performance.md` §3.                                                   |
| `INGRESS_IO_BACKEND`                                                                | `auto`             | `auto` (io_uring, else epoll), `io_uring` (fail if unavailable), `epoll`.                                                                         |
| `INGRESS_BODY_MODE`                                                                 | `copy`             | `copy` or `external` (zero-copy, held until GC); ADR-005.                                                                                         |
| `INGRESS_MAX_CONNECTIONS`                                                           | `2048`             | Per thread.                                                                                                                                       |
| `INGRESS_MAX_INFLIGHT`                                                              | `1024`             | Requests handed to JavaScript and not yet answered (also the ThreadSafeFunction queue bound); excess gets `503`.                                  |
| `INGRESS_BUFFER_BUDGET_BYTES`                                                       | `64 MiB`           | Native memory for request bodies; must be ≥ `MAX_PAYLOAD_BYTES`; exhaustion gets `503`.                                                           |
| `INGRESS_MAX_REQUEST_LINE_BYTES`, `INGRESS_MAX_HEADER_BYTES`, `INGRESS_MAX_HEADERS` | 8 KiB, 16 KiB, 64  | `414` / `431`.                                                                                                                                    |
| `INGRESS_MAX_REQUESTS_PER_CONNECTION`                                               | `100`              | Then `connection: close`.                                                                                                                         |
| `INGRESS_HEADER_TIMEOUT_MS`, `INGRESS_BODY_TIMEOUT_MS`                              | 10 s, 30 s         | `408`.                                                                                                                                            |
| `INGRESS_KEEPALIVE_IDLE_MS`                                                         | 5 s                | Idle keep-alive connections are closed.                                                                                                           |
| `INGRESS_RESPONSE_TIMEOUT_MS`                                                       | 30 s               | JavaScript did not answer: `503`. Also the shutdown grace period.                                                                                 |

**Native memory sizing.** Two ingress behaviours are fixed cost, not load-dependent, and are easy to under-provision for:

- Each ingress thread preallocates one simdjson parse tape sized to `MAX_PAYLOAD_BYTES` at startup (never grows or shrinks after) — budget roughly `INGRESS_THREADS × MAX_PAYLOAD_BYTES` of native memory for this alone, on top of `INGRESS_BUFFER_BUDGET_BYTES`.
- `INGRESS_BODY_MODE=external` ties the buffer-budget release to V8 garbage collection, so bursty traffic or an idle GC can produce spurious `503 overloaded` responses well before the byte budget is actually exhausted. This is why `copy` is the default (ADR-005); only switch to `external` after confirming with a load test that GC keeps up.

**io_uring in containers.** Docker's default seccomp profile denies io_uring.

- `docker-compose.yml` applies `docker/seccomp-io-uring.json` (Docker default + 3 io_uring syscalls) to the api service only.
- `API_SECCOMP_PROFILE=builtin docker compose up -d api` runs with Docker's default profile. The ingress then logs `ioUringErrno: 1` and uses epoll.
- **Kubernetes:** use a `Localhost` seccomp profile with the same content, or keep `RuntimeDefault` and accept epoll.
- **Kernel requirements:** Linux ≥ 5.19 with `kernel.io_uring_disabled=0` for io_uring. Any Linux has epoll.
- **Check:** `pulsehook_ingress_backend_info{backend}` shows what each pod selected.

**Ingress metrics.** The addon's counters are copied into Prometheus every 5 s and before every scrape:

- `pulsehook_ingress_requests_total{result=ok|client_error|server_error|overloaded}`;
- `pulsehook_ingress_parse_errors_total{kind=framing|smuggling|limit|timeout|json|content_type|route}`;
- `pulsehook_ingress_inflight`;
- `pulsehook_ingress_buffer_bytes`;
- `pulsehook_ingress_backend_info{backend}`.

The dashboard's _System health_ page shows the same data.

**Alerts:**

- `pulsehook_ingress_inflight` close to `INGRESS_MAX_INFLIGHT` means the application layer (DB, Redis) is the bottleneck.
- `result="overloaded"` above zero means requests were shed with `503`.
- `pulsehook_ingress_buffer_bytes` close to the budget means large bodies are arriving faster than they are processed.
- A rising `kind="smuggling"` or `kind="framing"` count usually means a misbehaving client or an attack.

## Alert rules and dashboard

`deploy/monitoring/` holds a ready Prometheus rule file, its `promtool` unit tests and a Grafana dashboard.

- **Scrape** the API (3000) and the worker (9464) at `/metrics` with the `METRICS_AUTH_TOKEN` bearer token, under the job names `pulsehook-api` and `pulsehook-worker`.
- **Rules:** `prometheus-alerts.yml` has 20 rules in seven groups: availability (target down, infrastructure errors, rate limiter failing open), ingress (overload shedding, 5xx ratio, smuggling/framing, buffer, backend), delivery (queue backlog, failed jobs, failure ratio, DLQ growth, breakers, SSRF blocks), outbox (publish failures, publisher stalled), Redis memory, and backups (no complete backup in 26 hours, no backup recorded, no passing restore check in 35 days).
- **Check:** `promtool check rules deploy/monitoring/prometheus-alerts.yml` and `promtool test rules deploy/monitoring/prometheus-alerts.test.yml` (run from that folder).
- **Backups** need node_exporter's textfile collector reading `BACKUP_METRICS_FILE` and `RESTORE_CHECK_METRICS_FILE` (see "Backups and restore check"); drop the group if backups are watched another way.
- **Redis memory** needs `redis_exporter`, which is not shipped; drop the group if Redis is watched another way. The ingress buffer rule uses a fixed 200 MiB; set it to about 80% of `INGRESS_BUFFER_BUDGET_BYTES`.
- **Dashboard:** import `grafana-dashboard.json` and pick the Prometheus data source.
- The thresholds are starting points. Tune them after the load test on the target host.

## Gateway settings: policy, caches, metrics

Design: ADR-018 (policy), ADR-024 (keep-alive), ADR-025 (source cache). All settings are documented in `.env.example`; compose passes the ones with safe defaults.

| Variable                                                     | Default                                     | Meaning                                                                                                                                                                                                                               |
| ------------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRUST_PROXY`                                                | empty (compose prod overlay: `uniquelocal`) | Hops whose `X-Forwarded-For` the API believes for sign-in throttling and audit: a hop count, or IPs, CIDRs and `loopback`/`linklocal`/`uniquelocal`. `true` is refused.                                                               |
| `POLICY_CACHE_TTL_SECONDS` / `POLICY_MAX_TTL_SECONDS`        | `30` / `3600`                               | In-process policy lifetime (the staleness bound if a pub/sub message is lost) / upper bound on any policy                                                                                                                             |
| `METRICS_AUTH_TOKEN` / `METRICS_ALLOW_UNAUTHENTICATED`       | — / `false`                                 | Bearer token for `GET /metrics` on the API and the worker (16+ characters). **Required when `NODE_ENV=production`** unless `METRICS_ALLOW_UNAUTHENTICATED=true`                                                                       |
| `<NAME>_FILE`                                                | —                                           | Read a secret from a file instead of the environment (`DATABASE_URL`, `REDIS_URL`, `ADMIN_API_KEY`, `API_KEYS_JSON`, `ENCRYPTION_KEY_CURRENT`, `ENCRYPTION_KEYS_JSON`, `METRICS_AUTH_TOKEN`); see Security-Model "Secrets from files" |
| `SOURCE_CACHE_TTL_MS` / `SOURCE_CACHE_MAX_ENTRIES`           | `5000` / `10000`                            | How long ingest keeps a webhook source and its encrypted secret in memory (`0` = off), and the size bound. Edits evict at once; the TTL bounds a lost bus message (ADR-025)                                                           |
| `DELIVERY_KEEP_ALIVE`                                        | `true`                                      | Reuse connections between deliveries to one endpoint (ADR-024); every request is still validated and IP-pinned. `false` opens one connection per request                                                                              |
| `DELIVERY_POOL_CONNECTIONS` / `DELIVERY_POOL_MAX_ORIGINS`    | `4` / `256`                                 | Connections per (endpoint, address), and endpoint pools kept open at once                                                                                                                                                             |
| `DELIVERY_POLICY_RECHECK_MS` / `DELIVERY_POLICY_MAX_HOLD_MS` | 5 min / 24 h                                | Held deliveries (suspended organization): re-check interval / dead-letter after                                                                                                                                                       |

**Upgrading an existing deployment: reserved key prefixes.** `phk_` (customer API keys) and `phs_` (user sessions) are reserved: the API dispatches on them, so a credential that merely starts with `phk_` is validated as a customer key and never reaches operator authentication. `scripts/generate-dev-env.sh` used to mint `ADMIN_API_KEY` with a `phk_` prefix, so an `.env` generated before this release locks the operator out with "Invalid API key" even though the value is unchanged. Fixed in PR #8: generated admin keys are now plain hex. On an existing environment, strip the prefix from `ADMIN_API_KEY` (or regenerate it) and restart the API. The same applies to any hand-written operator key.

An extension (accounts, member organizations and its scheduled jobs) is configured and operated from its own repository; its settings and runbooks are kept there.

## Scaling

- **API:** HTTP framing and JSON validation run on the ingress thread(s), HMAC runs on the Rust Tokio pool, and the request path is dominated by one DB transaction and a few Redis round trips. `pulsehook_ingestion_stage_duration_seconds{stage}` shows which stage dominates. Scale replicas on request rate and latency (`pulsehook_http_request_duration_seconds{route="/api/v1/webhooks/ingest/:tenantId"}`), and `INGRESS_THREADS` for large JSON bodies.
- **Workers:** scale on queue depth (`pulsehook_queue_depth{state="waiting"}`) and outbound latency. `WORKER_CONCURRENCY` bounds parallel deliveries per replica; deliveries are I/O-bound, so tens per replica is normal. The circuit breaker and delivery rate limits are shared through Redis, so adding replicas never multiplies the load on a single target beyond its rate limit.
- **Outbox recovery** is the `event.outbox-publish` job on the `pulsehook-maintenance` queue. Every worker upserts the same BullMQ job scheduler (every `OUTBOX_POLL_INTERVAL_MS`), and BullMQ produces one job per tick for the whole cluster, so adding workers does not multiply outbox scans. Each worker also triggers one catch-up run at startup. Enqueue is idempotent per row, so an overlapping run is harmless.

## Redis sizing

Redis holds:

- the BullMQ queue (job data is ids only, about 200 bytes per job, plus completed/failed retention);
- idempotency keys (about 150 bytes each for `IDEMPOTENCY_TTL_SECONDS`, default 24h);
- rate-limit buckets and breaker state (small, expiring).

Rough estimate: `peak events/day × 150 B` for idempotency, plus the retention of up to 10k completed jobs (24h) and 50k failed jobs (7d).

- **Required:** `maxmemory-policy noeviction`. BullMQ must never have keys evicted; with `noeviction`, a full Redis fails writes loudly (ingestion returns 503) instead of silently losing jobs.
- Enable **AOF** persistence (done in compose) so a restart does not drop queued jobs.
- Alert on memory above 80%.

## PostgreSQL vs MongoDB

| Topic          | PostgreSQL                                                                                           | MongoDB                                                                |
| -------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Transactions   | Any deployment                                                                                       | **Replica set required** (startup refuses standalone)                  |
| Schema changes | Prisma migrations (reviewed SQL)                                                                     | Indexes created on connect; data-shape changes need a migration script |
| Backups        | `scripts/backup-postgres.sh` (`pg_dump`) or PITR; see "Backups and restore check"                    | `mongodump --oplog` / oplog-based PITR                                 |
| Growth         | `events`, `delivery_attempts`, `outbox_records` grow unbounded; partition or archive by `created_at` | Same collections; consider TTL indexes or archiving                    |

Both use the same indexes (tenant + created_at for listings, pending-outbox scan, unique idempotency key).

**Connection pool sizing.** `DATABASE_POOL_SIZE` (default `10`) sets the driver's pool per process — Prisma's `connection_limit` query param on PostgreSQL, Mongoose's `maxPoolSize` on MongoDB. Previously left to each library's own default (Prisma: `num_cpus * 2 + 1`; Mongoose: `100`), which is unaccountable across a horizontally-scaled fleet. Size it against the database's own `max_connections`, divided across every `api` and `worker` replica.

**Switching the stack.** `DATABASE_URL` selects the adapter: `postgresql://…` (Prisma, the compose default) or `mongodb://…?replicaSet=rs0` (Mongoose; compose runs Mongo as a single-node replica set). To switch the local stack: `echo 'DATABASE_URL=mongodb://mongo:27017/pulsehook?replicaSet=rs0' >> .env && docker compose up -d api worker`. Both adapters pass the same behavioural contract suite.

### Running MongoDB mode beside the default stack

Compose defaults to PostgreSQL. To check MongoDB mode without stopping the default stack, run a second compose project from another checkout or worktree, with its own `.env`:

```bash
COMPOSE_PROJECT_NAME=pulsehook-mongo-verify ./scripts/generate-dev-env.sh
cat >> .env <<'EOF'
COMPOSE_PROJECT_NAME=pulsehook-mongo-verify
DATABASE_URL=mongodb://mongo:27017/pulsehook?replicaSet=rs0
API_PORT=13000
INGRESS_PORT=18080
DASHBOARD_PORT=13001
APP_SUBNET=172.30.0.0/24
ECHO_IP=172.30.0.100
DELIVERY_PRIVATE_NETWORK_ALLOWLIST=172.30.0.100/32
ELASTICSEARCH_ENABLED=false
EOF
docker compose up -d --no-build --wait mongo redis postgres migrate echo api worker dashboard
EXPECT_INGRESS_BACKEND=io_uring node scripts/verify-stack.mjs
docker compose down -v
```

- A stack uses ports 3000, 8080 and 3001 and the network `172.29.0.0/24` unless its `.env` says otherwise. The overrides above move this second stack off them, and `verify-stack` reads them from `.env`. Normally run one stack at a time instead.
- Both projects share the `pulsehook/*:local` image tags, so `--no-build` reuses the default checkout's images; building in the second checkout would retag them.
- `migrate` and PostgreSQL still start, because `api` depends on them; in MongoDB mode they hold no data.

## Queue retention

- Completed jobs are kept 24h (max 10k), failed jobs 7 days (max 50k): `DEFAULT_RETENTION` in `packages/queue`.
- Delivery history lives in the database (`delivery_attempts`), so queue retention can stay short.
- **Note:** once a job is removed by retention, re-publishing the same outbox row would create a new job. This only happens if a row is still `pending` after retention, which the outbox-publish job prevents in practice.

## DLQ operations

- **List:** dashboard → tenant → _Dead-letter queue_, or `GET /api/v1/tenants/:tenantId/dlq`.
- **Reasons:**
  - `permanent_failure:<category>`: `http_4xx`, `ssrf_blocked`, `malformed_destination`, `payload_integrity`;
  - `retries_exhausted`;
  - `processing_error`: the worker could not process the job, for example storage was unavailable for all BullMQ attempts.
- **Replay:** `POST /api/v1/dlq/:id/replay` (operator), or the dashboard _Replay_ button. This creates a new outbox row and job for the same event, and the DLQ entry and original attempts are kept as history. Fix the target first (URL, credentials, allowlist) or the replay will dead-letter again.
- **`payload_integrity`** means the stored ciphertext failed authentication. Treat it as a security incident (possible tampering or a missing historical key). Do not "fix" it by replaying.
- If storage was down when a job exhausted its processing attempts, the job stays in BullMQ's failed set (7 days) and shows in `pulsehook_queue_depth{state="failed"}`. Once storage recovers, the outbox row is already `published`, so re-drive it by replaying the event.

## Key rotation (encryption)

1. Generate a new key: `openssl rand -base64 32`.
2. Set `ENCRYPTION_KEY_ID_CURRENT=<new id>` and `ENCRYPTION_KEY_CURRENT=<new key>`, and **add the previous id and key** to `ENCRYPTION_KEYS_JSON` (`{"key-20260918":"<old key>"}`).
3. Roll the API and workers. New writes use the new key; existing records decrypt with their stored `keyId`.
4. Optionally re-encrypt old records in the background, then remove the old key from `ENCRYPTION_KEYS_JSON` once no record references it. Nothing forces an immediate rewrite.

A record whose `keyId` is not configured fails decryption, so the worker dead-letters it as `payload_integrity` and never sends it. Never remove a key that is still referenced.

**API keys:** add the new scoped key hash to `API_KEYS_JSON`, deploy, move clients over, then remove the old one. To rotate `ADMIN_API_KEY`, deploy a new value; dashboard sessions using the old key are redirected to login. **Webhook source secrets** are rotated by creating a new source, updating the provider, and deactivating the old source.

## Backups and restore check

For PostgreSQL in the compose stack. With a managed database, use its point-in-time recovery, and run the restore check on a staging stack from an exported dump.

```bash
scripts/backup-postgres.sh                                        # backups/pulsehook-<UTC time>.dump and .sha256
scripts/restore-check.sh backups/pulsehook-20261005T031500Z.dump  # restore, count rows, decrypt a sample
scripts/restore-check.sh latest                                   # the same for the newest dump in BACKUP_DIR
```

- **Backup.** A custom-format `pg_dump` with a SHA-256 file. It is kept only if `pg_restore` can list it. Dumps older than `BACKUP_KEEP_DAYS` (default 14) are deleted from `BACKUP_DIR` (default `backups/`). `BACKUP_COPY_COMMAND` copies it off the host as part of the run (run by `sh -c` with `BACKUP_DIR` and `BACKUP_FILE` set, for example `rclone copy "$BACKUP_DIR" offsite:pulsehook-backups`); a failed copy fails the run.
- **Restore check.** Restores the dump into a scratch database (`pulsehook_restore_check`) on the same server, and prints the schema version and every table's row count. It covers every schema in the dump, so an extension's own schema (tables named `schema.table`) is checked along with `public`. Then it runs `node dist/check-envelopes.js` in the `api` image with the current `.env`:
  - every key id that the encrypted columns reference must be configured;
  - a sample of rows per column and key (`RESTORE_CHECK_SAMPLE`, default 25) must decrypt.

  It prints key ids and counts, never what it decrypts, and exits non-zero on any failure. It always drops the scratch database, and needs about as much free disk as the live database.

- **Keys.** A dump is unreadable without its keys. Keep `.env` (or the secret files) in a secret manager with its own backup, and keep a retired key in `ENCRYPTION_KEYS_JSON` for as long as any backup written under it is kept.
- **MongoDB:** `mongodump --oplog` against the replica set. The restore check covers PostgreSQL only.

**Schedule it.** `deploy/backup/` holds systemd units: `pulsehook-backup.timer` runs the backup nightly at 03:15 UTC, and `pulsehook-restore-check.timer` runs `restore-check.sh latest` on the first of every month. Both read `/etc/pulsehook/backup.env` (from `backup.env.example`) and assume the checkout is `/opt/pulsehook`, with `COMPOSE_FILE` in its `.env` selecting the production overlay.

```bash
sudo install -d -m 700 /etc/pulsehook
sudo install -m 600 deploy/backup/backup.env.example /etc/pulsehook/backup.env    # set BACKUP_COPY_COMMAND
sudo cp deploy/backup/pulsehook-*.service deploy/backup/pulsehook-*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now pulsehook-backup.timer pulsehook-restore-check.timer
sudo systemctl start pulsehook-backup.service && sudo systemctl start pulsehook-restore-check.service   # first run now
systemctl list-timers 'pulsehook-*'                                                # next runs
journalctl -u pulsehook-backup.service                                            # what happened
```

- **Alerts.** With `BACKUP_METRICS_FILE` and `RESTORE_CHECK_METRICS_FILE` in node_exporter's textfile directory, each successful run records its time (and the dump's size), and the `pulsehook-backups` alert group fires when the last complete backup is over 26 hours old, when none was ever recorded, or when no restore check has passed in 35 days. A failed run leaves the old time in place, so a broken copy or an unreadable dump surfaces as a stale backup.
- **Cron** works too: `15 3 * * * /opt/pulsehook/scripts/backup-postgres.sh >> /var/log/pulsehook-backup.log 2>&1`, with the same variables exported.

## Log retention and Elasticsearch

- Logs are structured JSON on stdout (collect them with your platform's log shipper) and optionally shipped directly to Elasticsearch (`ELASTICSEARCH_ENABLED=true`).
- Keep 14–30 days of operational logs. Audit lines (`"audit": true`: payload views, replays, target and source changes) should go to longer retention.
- **When Elasticsearch is down** (verified live against the compose stack):
  - request handling, stdout logging and readiness are unaffected: `/health` and `/ready` stay 200;
  - ES shipping is an asynchronous, buffered bulk stream behind `ResilientStream`, which never propagates failures to the logger. Lines that cannot be shipped are dropped from ES only, and stdout remains the source of truth;
  - every failure is counted in `pulsehook_log_transport_errors_total{transport="elasticsearch"}`;
  - buffered log data is capped at 8 MB, so a slow ES cannot grow process memory;
  - **shipping resumes automatically** once ES is back: the ES client is recreated about 10 s after a failure, and no restart is needed.
- Why in-process and not a pino worker-thread transport: pino-elasticsearch's bulk helper never restarts after a failed flush, and its failure events do not cross the worker-thread boundary. A threaded transport therefore stopped shipping silently after the first outage until the process was restarted. This was observed against a real cluster and is why the design changed.

## Incident debugging

| Symptom                    | Look at                                                                                                                                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Providers get 503          | Body `error.code`: `OVERLOADED` / `UPSTREAM_TIMEOUT` / `SHUTTING_DOWN` come from the native ingress (`pulsehook_ingress_*`); otherwise `/ready`, `pulsehook_infrastructure_errors_total{component}`, Redis/DB health. Idempotency fails closed when Redis is down. |
| Providers get 400/413/415  | `pulsehook_ingress_parse_errors_total{kind}` and the response `error.code` (`MALFORMED_REQUEST`, `REQUEST_SMUGGLING`, `MALFORMED_BODY`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`). These are rejected in C++ and never logged by the application.             |
| Providers get 401          | `pulsehook_webhook_verification_failures_total{provider}`; wrong source id or rotated provider secret.                                                                                                                                                             |
| Deliveries delayed         | `pulsehook_queue_depth{state="delayed"}` (retrying), `pulsehook_circuit_breaker_rejections_total`, `pulsehook_rate_limit_rejections_total{scope="delivery"}`.                                                                                                      |
| Events stuck in `received` | pending outbox rows (`SELECT count(*) FROM outbox_records WHERE status='pending'`), `pulsehook_outbox_publish_failures_total`, `pulsehook_worker_jobs_total{job_name="event.outbox-publish"}`, worker logs.                                                        |
| A target stopped receiving | Dashboard target → circuit state; `pulsehook_circuit_breaker_open_total`; the target's DLQ entries.                                                                                                                                                                |
| SSRF blocks                | `pulsehook_ssrf_blocked_total{stage}`; attempt `errorCategory`. Internal targets need `DELIVERY_PRIVATE_NETWORK_ALLOWLIST`.                                                                                                                                        |

Every request log line carries `requestId` (echoed as the `X-Request-Id` response header). Worker lines carry `jobId`, `eventId`, `targetId` and `attempt`. Search by `eventId` to see the whole life of an event across API and worker.

## Graceful shutdown

- **API:** on `SIGTERM`, Nest shutdown hooks run in this order:
  1. The native ingress stops accepting and closes idle keep-alive connections.
  2. It lets in-flight webhooks finish, up to `INGRESS_RESPONSE_TIMEOUT_MS`. During that window new requests on open connections get `503 SHUTTING_DOWN` with `connection: close`.
  3. It force-closes whatever remains and joins its threads.
  4. The queue producer, the database and all Redis connections are closed.
- **Worker:** on `SIGTERM`, it:
  1. stops the outbox-publish consumer (waits for an in-flight run);
  2. calls `worker.close()`, which stops taking jobs and waits for in-flight deliveries, bounded by `WORKER_SHUTDOWN_TIMEOUT_MS`;
  3. closes the queue, the health server, storage and Redis.

  A delivery still running at the deadline keeps its BullMQ lock until the lock expires, and is then picked up by another worker (at-least-once, never lost). Compose sets `stop_grace_period: 45s`; in Kubernetes, set `terminationGracePeriodSeconds` above `WORKER_SHUTDOWN_TIMEOUT_MS`.

## Deployment strategy

The step-by-step production deployment (release blockers, specifications, a production compose overlay, TLS, backups and a go-live checklist) is in the Deployment-Guide note of the documentation vault.

- Build images from CI (`docker buildx build --target api|worker|dashboard|migrate`). Both native modules (Rust crypto and the C++ ingress) compile inside the build stage, which fetches pinned, hash-checked C++ sources, so build per target architecture.
- Per release: run `migrate` (backward-compatible migrations only), then roll the workers, then the API, then the dashboard. Rolling updates are safe because both old and new versions speak the same queue contract. Changes to job payloads must be additive.
- **Production configuration checklist:**
  - `NODE_ENV=production`, which forbids `DELIVERY_ALLOW_HTTP` and `DELIVERY_ALLOW_PRIVATE_NETWORK`;
  - `DELIVERY_PRIVATE_NETWORK_ALLOWLIST` only for approved internal CIDRs;
  - secrets from a secret manager;
  - `METRICS_AUTH_TOKEN` or network-level protection for `/metrics`;
  - `SWAGGER_ENABLED=false`: the application turns Swagger off in production by default, but `docker-compose.yml` sets `SWAGGER_ENABLED=true` unless `.env` overrides it;
  - TLS terminated in front of the webhook ingress (8080), the API and the dashboard;
  - only port 8080 exposed to webhook providers, and port 3000 kept internal;
  - explicit `CORS_ALLOWED_ORIGINS` only if browsers call the API directly (the dashboard does not need it).
