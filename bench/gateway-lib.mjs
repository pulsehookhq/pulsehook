/**
 * Helpers shared by the scripts that drive a RUNNING PulseHook stack
 * (gateway-bench.mjs, load-test.mjs): the management API, signed ingest
 * requests, and deltas of the Prometheus histograms on /metrics.
 */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

/** Values from the repository's .env, or {} when there is none (a remote host). */
function dotEnv() {
  try {
    const text = readFileSync(new URL("../.env", import.meta.url), "utf8");

    return Object.fromEntries(
      text
        .split("\n")
        .filter((l) => /^[A-Z_]+=/.test(l))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
  } catch {
    return {};
  }
}

const env = dotEnv();

export const ADMIN_KEY = process.env.ADMIN_API_KEY ?? env.ADMIN_API_KEY;
// /metrics needs this bearer token when METRICS_AUTH_TOKEN is set (required in production).
const METRICS_TOKEN = process.env.METRICS_AUTH_TOKEN ?? env.METRICS_AUTH_TOKEN;

export function managementApi(base) {
  return async function api(method, path, body) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN_KEY}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));

    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);

    return json;
  };
}

/** A JSON webhook body of roughly `bytes` bytes. */
export function payload(bytes) {
  let s = '{"type":"bench.event","items":[';
  let first = true;

  while (s.length + 64 < bytes) {
    s += (first ? "" : ",") + '{"sku":"SKU-0001","qty":3,"price":12.5,"tags":["a","b"]}';
    first = false;
  }

  return s + "]}";
}

/**
 * Creates a tenant with a generic source and one target, and returns what a
 * sender needs: the ingest URL and the signature of `raw`.
 */
export async function createSender(api, ingress, { name, destinationUrl, raw, rateLimitPerSec }) {
  const tenant = await api("POST", "/api/v1/tenants", { name });
  const source = await api("POST", `/api/v1/tenants/${tenant.id}/sources`, { provider: "generic", name: "bench-src" });

  await api("POST", `/api/v1/tenants/${tenant.id}/targets`, {
    name: "bench-target",
    destinationUrl,
    ...(rateLimitPerSec ? { rateLimitPerSec } : {}),
  });

  return {
    tenantId: tenant.id,
    url: `${ingress}/api/v1/webhooks/ingest/${tenant.id}?source=${source.id}`,
    signature: `sha256=${createHmac("sha256", source.signingSecret).update(raw).digest("hex")}`,
  };
}

export async function scrapeMetrics(base) {
  const res = await fetch(`${base}/metrics`, {
    headers: METRICS_TOKEN ? { authorization: `Bearer ${METRICS_TOKEN}` } : {},
  });

  if (!res.ok) throw new Error(`GET ${base}/metrics -> ${res.status} (set METRICS_AUTH_TOKEN?)`);

  return res.text();
}

/** Samples of one gauge or counter, keyed by the value of `label`. */
export function samples(text, metric, label) {
  const out = {};
  const re = new RegExp(`^${metric}\\{([^}]*)\\} (\\S+)$`);

  for (const line of text.split("\n")) {
    const m = re.exec(line);

    if (!m) continue;
    const key = new RegExp(`${label}="([^"]+)"`).exec(m[1])?.[1];

    if (key !== undefined) out[key] = (out[key] ?? 0) + Number(m[2]);
  }

  return out;
}

/** Snapshot of a histogram: per value of `label`, cumulative buckets plus sum and count. */
export function histogram(text, metric, label) {
  const series = {};
  const re = new RegExp(`^${metric}_(bucket|sum|count)\\{([^}]*)\\} (\\S+)$`);

  for (const line of text.split("\n")) {
    const m = re.exec(line);

    if (!m) continue;
    const key = new RegExp(`${label}="([^"]+)"`).exec(m[2])?.[1];

    if (!key) continue;
    const st = (series[key] ??= { buckets: new Map(), sum: 0, count: 0 });

    if (m[1] === "bucket") {
      const le = /le="([^"]+)"/.exec(m[2])?.[1];

      st.buckets.set(le === "+Inf" ? Infinity : Number(le), Number(m[3]));
    } else st[m[1]] = Number(m[3]);
  }

  return series;
}

/** Per series, the mean and interpolated quantiles over the window between two snapshots (like histogram_quantile). */
export function histogramDelta(before, after) {
  const out = {};

  for (const [key, b] of Object.entries(after)) {
    const a = before[key] ?? { buckets: new Map(), sum: 0, count: 0 };
    const count = b.count - a.count;

    if (count <= 0) continue;
    const buckets = [...b.buckets.entries()]
      .map(([le, c]) => [le, c - (a.buckets.get(le) ?? 0)])
      .sort((x, y) => x[0] - y[0]);

    const q = (p) => {
      const rank = p * count;
      let prevLe = 0;
      let prevCount = 0;

      for (const [le, c] of buckets) {
        if (c >= rank) {
          if (le === Infinity) return prevLe;

          return prevLe + ((le - prevLe) * (rank - prevCount)) / Math.max(1, c - prevCount);
        }

        prevLe = le;
        prevCount = c;
      }

      return prevLe;
    };

    out[key] = {
      count,
      mean_ms: ((b.sum - a.sum) / count) * 1000,
      p50_ms_est: q(0.5) * 1000,
      p99_ms_est: q(0.99) * 1000,
    };
  }

  return out;
}
