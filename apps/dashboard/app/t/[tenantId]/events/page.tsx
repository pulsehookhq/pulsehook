import Link from "next/link";
import { api } from "@/lib/api";
import type { EventSummary, Page, Tenant } from "@/lib/types";
import { formatDate } from "@/lib/utils";
import { StatusBadge } from "@/components/status-badge";
import { TenantNav } from "@/components/tenant-nav";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

export default async function EventsPage(props: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  const [params, searchParams] = await Promise.all([props.params, props.searchParams]);
  const tid = encodeURIComponent(params.tenantId);
  const qs = searchParams.cursor ? `&cursor=${encodeURIComponent(searchParams.cursor)}` : "";
  const [tenant, events] = await Promise.all([
    api<Tenant>(`/tenants/${tid}`),
    api<Page<EventSummary>>(`/tenants/${tid}/events?limit=50${qs}`),
  ]);
  return (
    <div>
      <TenantNav tenantId={tenant.id} tenantName={tenant.name} active="events" />
      <Card>
        <CardContent className="pt-6">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Event</TableHead>
                <TableHead>Provider</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Received</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.items.map((e) => (
                <TableRow key={e.id}>
                  <TableCell>
                    <Link href={`/events/${e.id}`} className="font-mono text-xs hover:underline">
                      {e.id}
                    </Link>
                  </TableCell>
                  <TableCell>{e.provider}</TableCell>
                  <TableCell>{e.eventType}</TableCell>
                  <TableCell>
                    <StatusBadge value={e.status} />
                  </TableCell>
                  <TableCell>{e.payloadMetadata.sizeBytes} B</TableCell>
                  <TableCell>{formatDate(e.receivedAt)}</TableCell>
                </TableRow>
              ))}
              {events.items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="text-muted-foreground">
                    No events yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
          {events.nextCursor && (
            <Link
              className="mt-4 inline-block text-sm underline"
              href={`/t/${tenant.id}/events?cursor=${encodeURIComponent(events.nextCursor)}`}
            >
              Next page →
            </Link>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
