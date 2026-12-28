#!/usr/bin/env node
/**
 * Verifies a running PulseHook docker compose stack end to end:
 * health/ready/metrics, signed ingestion → delivery to the echo consumer,
 * duplicates, retry, permanent failure → DLQ, SSRF (direct + redirect),
 * DLQ replay, SSE, and secret hygiene in container logs.
 *
 *   node scripts/verify-stack.mjs            # reads ADMIN_API_KEY from .env
 *   API_URL=http://localhost:3000 INGRESS_URL=http://localhost:8080 node scripts/verify-stack.mjs
 *   EXPECT_INGRESS_BACKEND=io_uring|epoll   # assert which I/O backend the native ingress selected
 *   ECHO_URL=http://<ECHO_IP>:8080          # when the stack runs with a non-default APP_SUBNET/ECHO_IP
 *   VERIFY_EXTENSION=/abs/path/checks.mjs   # also run an extension's checks (its default export, see below)
 */
import { createHmac, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";

const EXPECT_BACKEND = process.env.EXPECT_INGRESS_BACKEND;
const VERIFY_EXTENSION = process.env.VERIFY_EXTENSION;
const env = Object.fromEntries(
  readFileSync(new URL("../.env", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
// The generator writes the ports and the echo address it found free into .env.
const API = process.env.API_URL ?? `http://localhost:${env.API_PORT ?? 3000}`;
// Webhooks enter through the C++ ingress (ADR-002); management stays on API.
const INGRESS = process.env.INGRESS_URL ?? `http://localhost:${env.INGRESS_PORT ?? 8080}`;
const ECHO_IP = env.ECHO_IP ?? "172.29.0.100";
const KEY = process.env.ADMIN_API_KEY ?? env.ADMIN_API_KEY;
// /metrics (API and worker) needs this bearer token when METRICS_AUTH_TOKEN is set (required in production).
const METRICS_TOKEN = process.env.METRICS_AUTH_TOKEN ?? env.METRICS_AUTH_TOKEN;
const metricsHeaders = METRICS_TOKEN ? { authorization: `Bearer ${METRICS_TOKEN}` } : {};
// The demo echo consumer's address on the compose `app` network (ECHO_IP).
const ECHO = process.env.ECHO_URL ?? `http://${ECHO_IP}:8080`;

const results = [];

async function check(name, fn) {
  try {
    const detail = await fn();

    results.push({ name, ok: true, detail });
    console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    results.push({ name, ok: false, detail: err.message });
    console.log(`  ✘ ${name} — ${err.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function http(method, path, { body, raw, headers = {}, auth = true, key = KEY } = {}) {
  const h = { ...headers };

  if (auth) h.authorization = `Bearer ${key}`;

  if (body !== undefined) h["content-type"] = "application/json";
  const base = path.startsWith("/api/v1/webhooks/ingest") ? INGRESS : API;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: h,
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json = {};

  try {
    json = JSON.parse(text);
  } catch {
    json = { text };
  }

  return { status: res.status, body: json };
}

async function waitFor(probe, what, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;

  for (;;) {
    const v = await probe();

    if (v) return v;

    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

function echoReceived() {
  const out = execFileSync(
    "docker",
    ["compose", "exec", "-T", "echo", "wget", "-qO-", "http://127.0.0.1:8080/received"],
    // The demo consumer keeps every delivery it has seen; after benchmark runs
    // that is thousands of records, well past execFileSync's 1 MiB default.
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );

  return JSON.parse(out);
}

function workerMetrics() {
  return execFileSync(
    "docker",
    [
      "compose",
      "exec",
      "-T",
      "worker",
      "node",
      "-e",
      `fetch('http://127.0.0.1:9464/metrics',{headers:${JSON.stringify(metricsHeaders)}}).then(r=>r.text()).then(t=>process.stdout.write(t))`,
    ],
    { encoding: "utf8" },
  );
}

async function scenario(name, path, extraTarget = {}) {
  const tenant = (await http("POST", "/api/v1/tenants", { body: { name: `${name}-${Date.now()}` } })).body;
  const source = (await http("POST", `/api/v1/tenants/${tenant.id}/sources`, { body: { provider: "generic", name } }))
    .body;
  const target = (
    await http("POST", `/api/v1/tenants/${tenant.id}/targets`, {
      body: { name, destinationUrl: path.startsWith("http") ? path : `${ECHO}${path}`, ...extraTarget },
    })
  ).body;

  const send = (payload, eventId) => {
    const raw = JSON.stringify(payload);
    const sig = createHmac("sha256", source.signingSecret).update(raw).digest("hex");

    return http("POST", `/api/v1/webhooks/ingest/${tenant.id}?source=${source.id}`, {
      auth: false,
      raw,
      headers: {
        "content-type": "application/json",
        "x-pulsehook-signature": `sha256=${sig}`,
        ...(eventId ? { "x-pulsehook-event-id": eventId } : {}),
      },
    });
  };

  return { tenant, source, target, send };
}

const attempts = async (eventId) => (await http("GET", `/api/v1/events/${eventId}/attempts`)).body.items ?? [];
const dlq = async (tenantId) => (await http("GET", `/api/v1/tenants/${tenantId}/dlq`)).body.items ?? [];

console.log(`PulseHook stack verification against ${API}\n`);

await check("GET /health", async () => {
  const r = await http("GET", "/health", { auth: false });

  assert(r.status === 200 && r.body.status === "ok", `status ${r.status}`);
});
await check("GET /ready (database + redis)", async () => {
  const r = await http("GET", "/ready", { auth: false });

  assert(r.status === 200, `status ${r.status} ${JSON.stringify(r.body)}`);

  return JSON.stringify(r.body.checks);
});
await check("GET /metrics", async () => {
  const text = await (await fetch(`${API}/metrics`, { headers: metricsHeaders })).text();

  assert(text.includes("pulsehook_http_requests_total"), "missing pulsehook metrics");
});
await check("management API requires auth", async () => {
  assert((await http("GET", "/api/v1/tenants", { auth: false })).status === 401, "expected 401");
});

/** Raw HTTP/1.1 over TCP for inputs fetch() cannot produce (smuggling, bodies that never arrive). */
function rawIngress(bytes, timeoutMs = 8000) {
  const { hostname, port } = new URL(INGRESS);

  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: hostname, port: Number(port || 80) });
    let buf = "";
    let done = false;

    const finish = (closed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      const headEnd = buf.indexOf("\r\n\r\n");

      if (headEnd === -1) return reject(new Error(`no response; got ${JSON.stringify(buf)}`));
      const status = Number(buf.slice(9, 12));
      const m = /\r\ncontent-length: (\d+)/i.exec(buf.slice(0, headEnd));
      const body = buf.slice(headEnd + 4, headEnd + 4 + (m ? Number(m[1]) : 0));

      resolve({ status, body, closed, head: buf.slice(0, headEnd) });
    };

    const timer = setTimeout(() => finish(false), timeoutMs);

    socket.on("connect", () => socket.write(bytes));
    socket.on("data", (d) => {
      buf += d.toString("latin1");
      const headEnd = buf.indexOf("\r\n\r\n");

      if (headEnd === -1) return;
      const m = /\r\ncontent-length: (\d+)/i.exec(buf.slice(0, headEnd));

      if (buf.length >= headEnd + 4 + (m ? Number(m[1]) : 0)) setTimeout(() => finish(socket.destroyed), 200);
    });
    socket.on("close", () => finish(true));
    socket.on("error", reject);
  });
}

await check("native ingress is the webhook path (GET /api/v1/status)", async () => {
  const r = await http("GET", "/api/v1/status");

  assert(r.status === 200, `status ${r.status}`);
  const ingress = r.body.ingress ?? {};

  assert(ingress.mode === "native", `ingress mode ${ingress.mode}`);
  assert(["io_uring", "epoll"].includes(ingress.backend), `backend ${ingress.backend}`);

  if (EXPECT_BACKEND) assert(ingress.backend === EXPECT_BACKEND, `expected ${EXPECT_BACKEND}, got ${ingress.backend}`);

  return `backend=${ingress.backend} threads=${ingress.threads} state=${ingress.state}`;
});
await check("ingest route is not served on the management port", async () => {
  const r = await fetch(`${API}/api/v1/webhooks/ingest/t?source=s`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });

  assert(r.status === 404, `status ${r.status}`);
});
await check("management routes are not served on the ingress port", async () => {
  const r = await rawIngress("GET /api/v1/tenants HTTP/1.1\r\nHost: x\r\n\r\n");

  assert(r.status === 404, `status ${r.status}`);
  const h = await rawIngress("GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n");

  assert(h.status === 200, `healthz ${h.status}`);
});
await check("ingress rejects unsupported content types (415) before the app", async () => {
  const r = await http("POST", "/api/v1/webhooks/ingest/t?source=s", {
    auth: false,
    raw: "hello",
    headers: { "content-type": "text/plain" },
  });

  assert(
    r.status === 415 && r.body.error?.code === "UNSUPPORTED_MEDIA_TYPE",
    `status ${r.status} ${JSON.stringify(r.body)}`,
  );
});
await check("ingress rejects malformed JSON (400 MALFORMED_BODY) before the app", async () => {
  const r = await http("POST", "/api/v1/webhooks/ingest/t?source=s", {
    auth: false,
    raw: '{"x":',
    headers: { "content-type": "application/json" },
  });

  assert(r.status === 400 && r.body.error?.code === "MALFORMED_BODY", `status ${r.status} ${JSON.stringify(r.body)}`);
});
await check("ingress rejects oversized Content-Length (413) without reading the body", async () => {
  const r = await rawIngress(
    "POST /api/v1/webhooks/ingest/t?source=s HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n" +
      `Content-Length: ${Number(env.MAX_PAYLOAD_BYTES ?? 1048576) + 1}\r\n\r\n`,
  );

  assert(r.status === 413, `status ${r.status}`);
  assert(JSON.parse(r.body).error.code === "PAYLOAD_TOO_LARGE", "code");
  assert(r.closed, "connection should be closed");
});
await check("ingress rejects request smuggling (TE + CL) and closes the connection", async () => {
  const r = await rawIngress(
    "POST /api/v1/webhooks/ingest/t?source=s HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n" +
      "Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /admin HTTP/1.1\r\n\r\n",
  );

  assert(r.status === 400 && JSON.parse(r.body).error.code === "REQUEST_SMUGGLING", `status ${r.status} ${r.body}`);
  assert(r.closed, "connection should be closed");
});

let happy;
let happyEventId;

await check("webhook → verify → persist → queue → worker → SSRF check → delivery", async () => {
  happy = await scenario("happy", "/ok", { headers: { authorization: "Bearer downstream-demo-secret" } });
  const r = await happy.send({ order: 42, note: "verify-stack" }, `verify-${Date.now()}`);

  assert(r.status === 202, `ingest status ${r.status} ${JSON.stringify(r.body)}`);
  happyEventId = r.body.eventId;
  const a = await waitFor(
    async () => (await attempts(happyEventId)).find((x) => x.outcome === "success"),
    "successful attempt",
  );
  const got = echoReceived().find((x) => x.eventId === happyEventId);

  assert(
    got && got.idempotencyKey === happyEventId && got.hasAuthorization,
    "echo consumer did not receive expected delivery",
  );

  return `event ${happyEventId}, HTTP ${a.httpStatus}, ${a.latencyMs}ms`;
});
await check("delivery result persisted and event marked delivered", async () => {
  const e = await waitFor(async () => {
    const r = await http("GET", `/api/v1/events/${happyEventId}`);

    return r.body.status === "delivered" ? r.body : null;
  }, "delivered status");

  return `status=${e.status}`;
});
await check("duplicate webhook is acknowledged, not re-delivered", async () => {
  const eid = `dup-${Date.now()}`;
  const first = await happy.send({ d: 1 }, eid);
  const second = await happy.send({ d: 1 }, eid);

  assert(
    first.status === 202 && second.status === 200 && second.body.status === "duplicate",
    `got ${first.status}/${second.status}`,
  );
  assert(second.body.eventId === first.body.eventId, "duplicate returned a different event id");
});
await check("malformed signature rejected", async () => {
  const raw = JSON.stringify({ x: 1 });
  const r = await http("POST", `/api/v1/webhooks/ingest/${happy.tenant.id}?source=${happy.source.id}`, {
    auth: false,
    raw,
    headers: { "content-type": "application/json", "x-pulsehook-signature": `sha256=${"0".repeat(64)}` },
  });

  assert(r.status === 401, `status ${r.status}`);
});
await check("transient 503 retried with backoff, then delivered", async () => {
  const s = await scenario("flaky", "/flaky");
  const eid = (await s.send({ flaky: true })).body.eventId;
  const list = await waitFor(
    async () => {
      const a = await attempts(eid);

      return a.some((x) => x.outcome === "success") ? a : null;
    },
    "retry success",
    60_000,
  );

  return list
    .sort((x, y) => x.attemptNumber - y.attemptNumber)
    .map((x) => `${x.attemptNumber}:${x.httpStatus}`)
    .join(" → ");
});
let permanent;

await check("permanent 400 → no retry → DLQ", async () => {
  permanent = await scenario("permanent", "/status/400");
  const eid = (await permanent.send({ p: 1 })).body.eventId;
  const [entry] = await waitFor(async () => {
    const d = await dlq(permanent.tenant.id);

    return d.length ? d : null;
  }, "DLQ entry");

  assert(entry.reason === "permanent_failure:http_4xx" && entry.attemptCount === 1, JSON.stringify(entry));
  permanent.eventId = eid;
  permanent.dlqId = entry.id;

  return entry.reason;
});
await check("SSRF: cloud metadata destination blocked", async () => {
  const s = await scenario("ssrf-meta", "http://169.254.169.254/latest/meta-data/");

  await s.send({ s: 1 });
  const [entry] = await waitFor(async () => {
    const d = await dlq(s.tenant.id);

    return d.length ? d : null;
  }, "SSRF DLQ");

  assert(entry.reason === "permanent_failure:ssrf_blocked", entry.reason);
});
await check("SSRF: private address outside allowlist blocked", async () => {
  const s = await scenario("ssrf-private", `http://${ECHO_IP.replace(/\.\d+$/, ".1")}:8080/ok`);

  await s.send({ s: 2 });
  const [entry] = await waitFor(async () => {
    const d = await dlq(s.tenant.id);

    return d.length ? d : null;
  }, "SSRF DLQ");

  assert(entry.reason === "permanent_failure:ssrf_blocked", entry.reason);
});
await check("SSRF: redirect from allowed target into metadata blocked", async () => {
  const s = await scenario("ssrf-redirect", "/redirect-metadata");

  await s.send({ s: 3 });
  const [entry] = await waitFor(async () => {
    const d = await dlq(s.tenant.id);

    return d.length ? d : null;
  }, "redirect SSRF DLQ");

  assert(entry.reason === "permanent_failure:ssrf_blocked", entry.reason);
  assert(
    /pulsehook_ssrf_blocked_total\{stage="redirect"[^}]*\} [1-9]/.test(workerMetrics()),
    "redirect-stage SSRF metric not incremented",
  );
});
await check("DLQ replay after fixing the target preserves history", async () => {
  await http("PATCH", `/api/v1/targets/${permanent.target.id}`, { body: { destinationUrl: `${ECHO}/ok` } });
  const r = await http("POST", `/api/v1/dlq/${permanent.dlqId}/replay`);

  assert(r.status === 202, `replay status ${r.status}`);
  const a = await waitFor(async () => {
    const list = await attempts(permanent.eventId);

    return list.length === 2 ? list : null;
  }, "replayed attempt");
  const replayed = a.find((x) => x.isReplay);

  assert(replayed?.outcome === "success", JSON.stringify(a));
  assert((await dlq(permanent.tenant.id)).length === 1, "DLQ history should be preserved");
});
await check("SSE stream delivers live updates (single-use ticket)", async () => {
  const { ticket } = (await http("POST", "/api/v1/stream/ticket")).body;
  const ctrl = new AbortController();
  const res = await fetch(`${API}/api/v1/stream?ticket=${ticket}`, { signal: ctrl.signal });

  assert(res.status === 200, `stream status ${res.status}`);
  const reader = res.body.getReader();
  let buf = "";
  const done = (async () => {
    while (!buf.includes("event: delivery.attempted")) {
      const { value, done: end } = await reader.read();

      if (end) break;
      buf += Buffer.from(value).toString("utf8");
    }
  })();

  await new Promise((r) => setTimeout(r, 300));
  await happy.send({ sse: true });
  await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("no SSE event")), 20_000))]);
  ctrl.abort();
  assert(buf.includes("event: event.received"), "missing event.received");
  assert((await fetch(`${API}/api/v1/stream?ticket=${ticket}`)).status === 401, "ticket reused");
});
await check("metrics reflect ingestion and delivery", async () => {
  const apiText = await (await fetch(`${API}/metrics`, { headers: metricsHeaders })).text();
  const workerText = workerMetrics();

  assert(
    /pulsehook_webhook_ingestion_total\{provider="generic",outcome="accepted"[^}]*\} [1-9]/.test(apiText),
    "ingested counter",
  );
  assert(/pulsehook_webhook_duplicates_total\{[^}]*\} [1-9]/.test(apiText), "idempotency counter");
  assert(/pulsehook_delivery_total\{outcome="success"[^}]*\} [1-9]/.test(workerText), "delivery counter");
  assert(/pulsehook_dlq_total\{[^}]*\} [1-9]/.test(workerText), "dlq counter");
  assert(/pulsehook_delivery_retries_total\{[^}]*\} [1-9]/.test(workerText), "retry counter");
  assert(
    /pulsehook_ingress_backend_info\{[^}]*backend="(io_uring|epoll)"[^}]*\} 1/.test(apiText),
    "ingress backend info",
  );
  assert(/pulsehook_ingress_requests_total\{[^}]*result="ok"[^}]*\} [1-9]/.test(apiText), "ingress ok counter");
  assert(
    /pulsehook_ingress_parse_errors_total\{[^}]*kind="smuggling"[^}]*\} [1-9]/.test(apiText),
    "ingress smuggling counter",
  );
  assert(/pulsehook_ingress_parse_errors_total\{[^}]*kind="limit"[^}]*\} [1-9]/.test(apiText), "ingress limit counter");
  assert(
    /pulsehook_ingestion_stage_duration_seconds_count\{[^}]*stage="persist"[^}]*\} [1-9]/.test(apiText),
    "stage histogram",
  );
});
// --- An extension's own checks ---------------------------------------------------------------------------------
// The module's default export receives the helpers and returns the secrets it created, for the log scan below.
const extensionSecrets = VERIFY_EXTENSION
  ? ((await (await import(VERIFY_EXTENSION)).default({ check, assert, http, waitFor, ECHO })) ?? [])
  : [];

await check("no secrets in container logs", async () => {
  const logs = execFileSync("docker", ["compose", "logs", "--no-color", "api", "worker", "dashboard"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

  for (const secret of [
    KEY,
    env.ENCRYPTION_KEY_CURRENT,
    env.DASHBOARD_SESSION_SECRET,
    happy.source.signingSecret,
    "downstream-demo-secret",
    // The extension's own credentials (absent if its checks failed early).
    ...extensionSecrets.filter(Boolean),
  ]) {
    assert(secret && !logs.includes(secret), "a secret value appeared in logs");
  }

  return `${logs.split("\n").length} log lines scanned`;
});

const failed = results.filter((r) => !r.ok);

console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
