import { api } from "@/lib/api";
import type { SystemStatus } from "@/lib/types";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export const dynamic = "force-dynamic";

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

export default async function HealthPage() {
  const status = await api<SystemStatus>("/status");
  const ingress = status.ingress;
  const rejectedBeforeApp = ingress ? Object.values(ingress.parseErrors).reduce((sum, n) => sum + n, 0) : 0;
  const rows: Array<[string, boolean | null, string]> = [
    ["Database", status.checks.database, status.database.driver],
    ["Redis", status.checks.redis, "idempotency, queue, rate limits, circuit breakers"],
    [
      "Elasticsearch log shipping",
      null,
      status.elasticsearch.enabled ? "enabled (optional; never affects readiness)" : "disabled",
    ],
  ];
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">System health</h1>
      <Card>
        <CardHeader>
          <CardTitle>Dependencies</CardTitle>
        </CardHeader>
        <CardContent>
          <ul className="divide-y text-sm">
            {rows.map(([name, ok, detail]) => (
              <li key={name} className="flex items-center justify-between py-3">
                <div>
                  <p className="font-medium">{name}</p>
                  <p className="text-muted-foreground">{detail}</p>
                </div>
                {ok === null ? <StatusBadge value="optional" /> : <StatusBadge value={ok ? "active" : "failed"} />}
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Webhook ingress</CardTitle>
        </CardHeader>
        <CardContent>
          {ingress ? (
            <div className="space-y-4 text-sm">
              <div className="flex items-center justify-between">
                <div>
                  <p className="font-medium">
                    {ingress.mode === "native" ? "Native C++ ingress" : "Node (Express) ingress"}
                    {ingress.port !== null ? ` · port ${ingress.port}` : ""}
                  </p>
                  <p className="text-muted-foreground">
                    I/O backend {ingress.backend} · {ingress.threads} thread{ingress.threads === 1 ? "" : "s"} · state{" "}
                    {ingress.state}
                  </p>
                </div>
                <StatusBadge
                  value={ingress.state === "running" ? "active" : ingress.mode === "node" ? "optional" : "failed"}
                />
              </div>
              <dl className="grid grid-cols-2 gap-4 md:grid-cols-4">
                {(
                  [
                    ["in-flight", ingress.inflight],
                    ["active connections", ingress.connectionsActive],
                    ["requests", ingress.requestsTotal],
                    ["handed to app", ingress.requestsDispatched],
                    [
                      "buffer budget",
                      `${formatBytes(ingress.bufferBytesUsed)} / ${formatBytes(ingress.bufferBytesLimit)}`,
                    ],
                    ["overloaded (503)", ingress.overloaded],
                    ["app timeouts", ingress.appTimeouts],
                    ["rejected before app", rejectedBeforeApp],
                  ] as Array<[string, number | string]>
                ).map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="text-2xl font-semibold">{value}</dd>
                  </div>
                ))}
              </dl>
              <p className="text-muted-foreground">
                Rejections: framing {ingress.parseErrors.framing} · smuggling {ingress.parseErrors.smuggling} · limits{" "}
                {ingress.parseErrors.limit} · timeouts {ingress.parseErrors.timeout} · JSON {ingress.parseErrors.json} ·
                content-type {ingress.parseErrors.contentType} · route {ingress.parseErrors.route}
              </p>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Ingress status not reported by this API version.</p>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Delivery queue</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-3 gap-4 text-sm">
            {Object.entries(status.queue ?? {}).map(([state, count]) => (
              <div key={state}>
                <dt className="text-muted-foreground">{state}</dt>
                <dd className="text-2xl font-semibold">{count}</dd>
              </div>
            ))}
          </dl>
        </CardContent>
      </Card>
    </div>
  );
}
