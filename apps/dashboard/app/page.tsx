import Link from "next/link";
import { redirect } from "next/navigation";
import { api } from "@/lib/api";
import { PrincipalKind } from "@/lib/constants";
import { currentPrincipal } from "@/lib/me";
import type { Page, SystemStatus, Tenant } from "@/lib/types";
import { LiveFeed } from "@/components/live-feed";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export const dynamic = "force-dynamic";

/**
 * Operators get the overview with infrastructure status; a customer API key
 * lands in its own organization.
 */
export default async function HomePage() {
  const me = await currentPrincipal();
  if (!me) redirect("/login");
  if (me.kind === PrincipalKind.ApiKey) redirect(`/t/${me.organizationId}/events`);

  const [status, tenants] = await Promise.all([api<SystemStatus>("/status"), api<Page<Tenant>>("/tenants?limit=50")]);
  const queue = status.queue ?? {};
  const stats: Array<[string, number | string]> = [
    ["Waiting", queue.waiting ?? "—"],
    ["Active", queue.active ?? "—"],
    ["Delayed (retrying)", queue.delayed ?? "—"],
    ["Failed jobs", queue.failed ?? "—"],
  ];
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Operator overview</h1>
      <div className="grid gap-4 md:grid-cols-4">
        {stats.map(([label, value]) => (
          <Card key={label}>
            <CardHeader className="pb-2">
              <CardDescription>{label}</CardDescription>
              <CardTitle className="text-3xl">{value}</CardTitle>
            </CardHeader>
          </Card>
        ))}
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Tenants</CardTitle>
            <CardDescription>
              Database: {status.database.driver} · Redis {status.checks.redis ? "up" : "down"} · DB{" "}
              {status.checks.database ? "up" : "down"}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="divide-y text-sm">
              {tenants.items.map((t) => (
                <li key={t.id} className="flex items-center justify-between py-2">
                  <Link href={`/t/${t.id}/events`} className="font-medium hover:underline">
                    {t.name}
                  </Link>
                  <StatusBadge value={t.status} />
                </li>
              ))}
              {tenants.items.length === 0 && <li className="py-2 text-muted-foreground">No tenants yet.</li>}
            </ul>
          </CardContent>
        </Card>
        <LiveFeed />
      </div>
    </div>
  );
}
