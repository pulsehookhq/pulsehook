import Link from "next/link";
import { api } from "@/lib/api";
import type { DeadLetter, Page, Tenant } from "@/lib/types";
import { formatDate } from "@/lib/utils";
import { TenantNav } from "@/components/tenant-nav";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { replayDeadLetterAction } from "@/app/actions";

export const dynamic = "force-dynamic";

export default async function DlqPage(props: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  const [params, searchParams] = await Promise.all([props.params, props.searchParams]);
  const tid = encodeURIComponent(params.tenantId);
  const qs = searchParams.cursor ? `&cursor=${encodeURIComponent(searchParams.cursor)}` : "";
  const [tenant, dlq] = await Promise.all([
    api<Tenant>(`/tenants/${tid}`),
    api<Page<DeadLetter>>(`/tenants/${tid}/dlq?limit=50${qs}`),
  ]);
  return (
    <div className="space-y-6">
      <TenantNav tenantId={tenant.id} tenantName={tenant.name} active="dlq" />
      <Card>
        <CardHeader>
          <CardTitle>Dead-letter queue</CardTitle>
          <CardDescription>
            Deliveries that exhausted retries or failed permanently. Replay creates a new delivery of the same event;
            the original history is kept. Payloads are not shown here.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Event</TableHead>
                <TableHead>Target</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead>Attempts</TableHead>
                <TableHead>Last error</TableHead>
                <TableHead>Dead-lettered</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {dlq.items.map((d) => (
                <TableRow key={d.id}>
                  <TableCell>
                    <Link href={`/events/${d.eventId}`} className="font-mono text-xs hover:underline">
                      {d.eventId}
                    </Link>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{d.targetId}</TableCell>
                  <TableCell>{d.reason}</TableCell>
                  <TableCell>{d.attemptCount}</TableCell>
                  <TableCell>{d.lastErrorCategory ?? "—"}</TableCell>
                  <TableCell>{formatDate(d.createdAt)}</TableCell>
                  <TableCell className="text-right">
                    <form action={replayDeadLetterAction.bind(null, tenant.id, d.id)}>
                      <Button size="sm">Replay</Button>
                    </form>
                  </TableCell>
                </TableRow>
              ))}
              {dlq.items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-muted-foreground">
                    Nothing dead-lettered.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
