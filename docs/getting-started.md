# Getting started with PulseHook

This guide takes you from nothing to a webhook delivered, retried and replayed. It is for people who want to **use** PulseHook. Running it in production is covered in [Operations](operations.md).

## What PulseHook does

PulseHook sits between the services that send you webhooks (Stripe, GitHub, Shopify, your own systems) and the services that need them.

```text
 provider ──signed POST──▶ PulseHook ingress (:8080) ──▶ your target(s)
                              │  verify signature · deduplicate · encrypt · store
                              └─ retries with backoff · circuit breaker · dead-letter queue · replay
```

- **Authenticates** every request with the provider's signature, over the exact bytes received.
- **Deduplicates** repeated deliveries.
- **Stores** the payload encrypted (AES-256-GCM).
- **Delivers** it to your targets **at least once**: a target can see the same event twice, so make consumers idempotent. PulseHook never claims exactly-once.
- **Keeps what failed**: after the retries are used up the event goes to a dead-letter queue (DLQ), where you can inspect it and replay it.

## Words you will see

| Term        | Meaning                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| **Tenant**  | A customer or team. Everything below belongs to one tenant, and tenants cannot see each other.               |
| **Source**  | A sender you trust: a provider type (`generic`, `stripe`, `github`, `shopify`), a name and a signing secret. |
| **Target**  | A destination URL that receives the events.                                                                  |
| **Event**   | One accepted webhook.                                                                                        |
| **Attempt** | One try to deliver an event to a target.                                                                     |
| **DLQ**     | The dead-letter queue: events that could not be delivered.                                                   |

## 1. Start the stack

You need Docker with Compose v2, `openssl`, `curl` and `jq` on Linux or macOS. The native modules are compiled inside the images.

```bash
git clone <this repository> pulsehook && cd pulsehook
./scripts/generate-dev-env.sh      # once: random secrets into .env
docker compose up -d --build       # the first build takes a few minutes
docker compose ps                  # wait for "healthy" (migrate shows "Exited (0)")
curl -s localhost:3000/ready       # {"status":"ready",...}
```

Keep the generated `.env` for as long as the Docker volumes exist: the encryption keys in it are the only way to read what was stored.

The stack always uses the addresses below. Run one PulseHook stack at a time: stop another one first with `docker compose down` in its folder. The generator warns if a port or the `172.29.0.0/24` network is already taken.

| Address                 | What it is                                                                       |
| ----------------------- | -------------------------------------------------------------------------------- |
| `http://localhost:8080` | Webhook ingress. This is the only port providers should reach.                   |
| `http://localhost:3000` | Management API. Swagger is at `/api/v1/docs`.                                    |
| `http://localhost:3001` | Dashboard. Sign in with `ADMIN_API_KEY` from `.env`, and open it as `localhost`. |

The C++ ingress needs Linux. Elsewhere, set `INGRESS_MODE=node`, which serves webhooks from the API process (run at least two API replicas).

## 2. Create a tenant, a source and a target

Every management call sends `Authorization: Bearer <key>`. For a first try use the admin key.

```bash
KEY=$(grep ADMIN_API_KEY .env | cut -d= -f2)
API=localhost:3000/api/v1
auth=(-H "authorization: Bearer $KEY" -H 'content-type: application/json')

# a tenant
T=$(curl -s "${auth[@]}" -d '{"name":"acme"}' $API/tenants | jq -r .id)

# a source: the signing secret is returned ONCE, so keep it
SRC=$(curl -s "${auth[@]}" -d '{"provider":"generic","name":"demo"}' $API/tenants/$T/sources)
S=$(echo "$SRC" | jq -r .id); SECRET=$(echo "$SRC" | jq -r .signingSecret)

# a target: the bundled echo consumer
curl -s "${auth[@]}" -d '{"name":"echo","destinationUrl":"http://172.29.0.100:8080/ok"}' $API/tenants/$T/targets
```

Optional fields:

- **Source:** `secret` (bring your own, 16 to 512 characters, instead of a generated one) and `allowedEventTypes`.
- **Target:** `headers` (for example a downstream `Authorization`; stored encrypted and never returned), `timeoutMs`, `rateLimitPerSec` and `retryPolicyOverride` (`maxAttempts`, `baseDelayMs`, `maxDelayMs`, `jitterFactor`).

## 3. Send a signed webhook

For the `generic` provider, sign the raw body with HMAC-SHA256 and send it as `X-PulseHook-Signature: sha256=<hex>`:

```bash
BODY='{"order":1}'
SIG=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $2}')
curl -i -H 'content-type: application/json' \
     -H "x-pulsehook-signature: sha256=$SIG" \
     -H 'x-pulsehook-event-id: order-1' \
     -d "$BODY" "localhost:8080/api/v1/webhooks/ingest/$T?source=$S"
```

`202 Accepted` means the event is stored, with its delivery job queued in the same database transaction. Send the same request again and you get `200` with `"status":"duplicate"` and the original event id; nothing is delivered twice. An event type the source does not allow (`allowedEventTypes`) also gets `200`, with `"status":"ignored"`. A provider should not retry either one.

Things to know:

- The body is signed **as received**; if anything re-encodes it before it reaches PulseHook, the signature fails.
- The body must be JSON (`application/json` or `application/*+json`) or form-encoded (`application/x-www-form-urlencoded`); other content types get `415`, and invalid JSON gets `400`. It must be at most `MAX_PAYLOAD_BYTES` (1 MiB by default), or it is refused with `413` before it is read.
- Errors always look like `{"error":{"code","message",…}}`.
- Never put a secret in a URL or log line you share.

### Pointing a real provider at it

Create the source with the matching `provider`, copy its signing secret into the provider's settings, and give the provider the ingest URL. It must be reachable over HTTPS, so put a TLS proxy in front of port 8080 (an example is in `deploy/Caddyfile.example`).

| Provider  | Header PulseHook verifies             | Replay protection                                                                 |
| --------- | ------------------------------------- | --------------------------------------------------------------------------------- |
| `generic` | `X-PulseHook-Signature: sha256=<hex>` | Deduplication                                                                     |
| `stripe`  | `Stripe-Signature`                    | Rejected when the signed timestamp is more than 5 minutes off, plus deduplication |
| `github`  | `X-Hub-Signature-256`                 | Deduplication                                                                     |
| `shopify` | `X-Shopify-Hmac-SHA256`               | Deduplication                                                                     |

**Deduplication key**, in order: your `Idempotency-Key` header (up to 256 characters), then the provider's event id, then a hash of the body.

## 4. Watch it arrive

```bash
curl -s "${auth[@]}" "$API/tenants/$T/events" | jq                 # events, newest first
EV=<an event id from the list>
curl -s "${auth[@]}" "$API/events/$EV/attempts" | jq               # every delivery try
```

In the dashboard, open the tenant to see its events (each with its delivery attempts), sources, targets, the dead-letter queue and a live feed. Request bodies are never shown there; for a failed attempt it shows the sanitised response headers and body from your target.

## 5. When delivery fails

PulseHook retries with exponential backoff and jitter:

```text
delay = min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS × 2^(attempt-1)) + random jitter
```

The defaults are 8 attempts, 1 s base, 5 min cap and 20 % jitter (see `.env.example`); a target can override them.

- A target that keeps failing trips a **circuit breaker**: deliveries to it pause for a while, then one probe tests it. Other targets are not affected.
- Some failures are final at once, such as a `4xx` answer, a destination blocked by the SSRF rules, or a malformed URL. These go straight to the DLQ.
- When retries run out the event goes to the DLQ with the reason (`retries_exhausted`, `permanent_failure:<category>` or `processing_error`).

### Inspect and replay

```bash
curl -s "${auth[@]}" "$API/tenants/$T/dlq" | jq                    # what is stuck, and why
curl -s -X POST "${auth[@]}" "$API/dlq/<deadLetterId>/replay"       # re-send one dead letter
curl -s -X POST "${auth[@]}" -d '{"targetId":"<targetId>"}' "$API/events/$EV/replay"   # replay any event to a target
```

A replay creates **new** attempts for the same event, flagged as replays; the original history is kept. Fix the target first (URL, credentials), or the replay will dead-letter again. A dead letter with the reason `payload_integrity` means the stored data failed authentication: treat it as a security incident and do not replay it.

## 6. Destinations are checked

Every outbound request goes through the SSRF guard: each DNS answer and redirect is validated, and the connection is pinned to the address that was checked. Private networks, loopback and metadata addresses are refused.

- In development the compose file allows the bundled echo consumer.
- In production (`NODE_ENV=production`) `DELIVERY_ALLOW_HTTP` and `DELIVERY_ALLOW_PRIVATE_NETWORK` are forbidden. To reach an internal service, list its address range in `DELIVERY_PRIVATE_NETWORK_ALLOWLIST`.

## 7. Keys, people and scopes

- The admin key is for bootstrapping. For day-to-day use, create scoped API keys for an organization, with a role, under `/organizations/:org/api-keys`. Keys start with `phk_`, are shown once and are stored hashed.
- Projects and environments (`/organizations/:org/projects`) let you separate, for example, staging from production traffic inside one organization.
- A request for another tenant's resource answers `404`, never `403`.
- The audit log is at `/organizations/:org/audit-logs`.

## 8. What to do before real traffic

The short list; [Operations](operations.md) has the details.

1. Run on **HTTPS** with a TLS proxy in front of 8080, the API and the dashboard. Expose only 8080 to providers.
2. Set `NODE_ENV=production`, keep `TRUST_PROXY` correct for your proxy, and set `SWAGGER_ENABLED=false`.
3. Protect `/metrics` (`METRICS_AUTH_TOKEN` or the network) and wire up the alert rules and dashboard in `deploy/monitoring/`.
4. Take **backups** and run the restore check: it proves the backup decrypts with your keys. Back up the encryption keys separately, and keep a retired key while backups that used it exist.
5. Load-test on your hardware with `bench/load-test.mjs` (see [Performance](performance.md)) to size the deployment.
6. Make your consumers **idempotent**. Delivery is at least once.

## Where to go next

| I want to …                                | Read                                |
| ------------------------------------------ | ----------------------------------- |
| Run, scale, back up and debug it           | [Operations](operations.md)         |
| Understand the protections                 | [Security](security.md)             |
| See how a request flows through the system | [Execution flow](execution-flow.md) |
| Know the design and its reasons            | [Architecture](architecture.md)     |
| Size a deployment                          | [Performance](performance.md)       |
| Run or write tests                         | [Testing](testing.md)               |
| Report a vulnerability                     | [SECURITY.md](../SECURITY.md)       |

## Troubleshooting

| Symptom                                                        | Likely cause                                                                                                                                                             |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `docker compose up` stops with exit code `78`                  | Invalid configuration. `docker compose logs api` lists the settings at fault.                                                                                            |
| `/ready` returns `503`                                         | The database or Redis is not reachable yet.                                                                                                                              |
| Port 8080 refuses connections                                  | The API is still starting; the ingress opens after bootstrap.                                                                                                            |
| `401` on the ingest URL                                        | The signature does not match: wrong secret, a re-encoded body, or the wrong header for the provider.                                                                     |
| `413`                                                          | The body is larger than `MAX_PAYLOAD_BYTES`.                                                                                                                             |
| `415`                                                          | The content type is neither JSON nor form-encoded.                                                                                                                       |
| Events accepted but never delivered                            | Check `docker compose logs worker`; the target may be inactive or its circuit breaker open.                                                                              |
| Cannot sign in to the dashboard                                | Use `ADMIN_API_KEY` from `.env`, and open it as `localhost`, not by a LAN address.                                                                                       |
| `Pool overlaps with other one`, or a port is already allocated | Another PulseHook stack is running, or left its network behind. Run `docker compose down` in that stack's folder, or `docker network rm <name>` for a left-over network. |
| Everything unreadable after `down -v`                          | The volumes were deleted; `.env` and the volumes belong together.                                                                                                        |
