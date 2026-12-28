import Link from "next/link";
import { api } from "@/lib/api";
import type { Attempt, EventSummary, Page, Target } from "@/lib/types";
import { formatDate } from "@/lib/utils";
import { ActionForm } from "@/components/action-form";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { replayEventAction } from "@/app/actions";

export const dynamic = "force-dynamic";

export default async function EventDetailPage(props: { params: Promise<{ eventId: string }> }) {
  const params = await props.params;
  const eid = encodeURIComponent(params.eventId);
  const [event, attempts] = await Promise.all([
    api<EventSummary>(`/events/${eid}`),
    api<Page<Attempt>>(`/events/${eid}/attempts?limit=100`),
  ]);
  const targets = await api<Page<Target>>(`/tenants/${encodeURIComponent(event.tenantId)}/targets?limit=100`);
  const fields: Array<[string, React.ReactNode]> = [
    ["Status", <StatusBadge key="s" value={event.status} />],
    ["Provider / type", `${event.provider} / ${event.eventType}`],
    ["External id", event.externalEventId ?? "—"],
    [
      "Idempotency key",
      <span key="k" className="break-all font-mono text-xs">
        {event.idempotencyKey}
      </span>,
    ],
    [
      "Payload",
      `${event.payloadMetadata.sizeBytes} B, ${event.payloadMetadata.contentType ?? "unknown type"} (encrypted, key ${event.encryptionKeyId})`,
    ],
    [
      "SHA-256",
      <span key="h" className="break-all font-mono text-xs">
        {event.payloadHash}
      </span>,
    ],
    ["Received", formatDate(event.receivedAt)],
  ];
  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">
        <Link href={`/t/${event.tenantId}/events`} className="hover:underline">
          ← Events
        </Link>
      </p>
      <h1 className="font-mono text-xl">{event.id}</h1>
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Details</CardTitle>
            <CardDescription>
              Decrypted payloads are not shown in the dashboard; admins can fetch them via the audited API endpoint.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <dl className="grid grid-cols-3 gap-y-3 text-sm">
              {fields.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-muted-foreground">{k}</dt>
                  <dd className="col-span-2">{v}</dd>
                </div>
              ))}
            </dl>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Replay</CardTitle>
            <CardDescription>
              Re-deliver this event to a target. History is preserved and the replay is audited.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ActionForm action={replayEventAction.bind(null, event.id)} submitLabel="Replay" className="space-y-3">
              <div className="w-full space-y-2">
                <Label htmlFor="targetId">Target</Label>
                <select
                  id="targetId"
                  name="targetId"
                  required
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  {targets.items
                    .filter((t) => t.active)
                    .map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                </select>
              </div>
            </ActionForm>
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Delivery attempts</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>#</TableHead>
                <TableHead>Target</TableHead>
                <TableHead>Outcome</TableHead>
                <TableHead>HTTP</TableHead>
                <TableHead>Latency</TableHead>
                <TableHead>Error</TableHead>
                <TableHead>Replay</TableHead>
                <TableHead>At</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {attempts.items.map((a) => (
                <TableRow key={a.id}>
                  <TableCell>{a.attemptNumber}</TableCell>
                  <TableCell className="font-mono text-xs">
                    {targets.items.find((t) => t.id === a.targetId)?.name ?? a.targetId}
                  </TableCell>
                  <TableCell>
                    <StatusBadge value={a.outcome} />
                  </TableCell>
                  <TableCell>{a.httpStatus ?? "—"}</TableCell>
                  <TableCell>{a.latencyMs} ms</TableCell>
                  <TableCell>{a.errorCategory ?? "—"}</TableCell>
                  <TableCell>{a.isReplay ? "yes" : ""}</TableCell>
                  <TableCell>{formatDate(a.createdAt)}</TableCell>
                </TableRow>
              ))}
              {attempts.items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="text-muted-foreground">
                    No attempts yet.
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
