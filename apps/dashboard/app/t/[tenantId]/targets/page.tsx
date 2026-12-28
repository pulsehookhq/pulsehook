import { api } from "@/lib/api";
import type { Page, Target, Tenant } from "@/lib/types";
import { ActionForm } from "@/components/action-form";
import { StatusBadge } from "@/components/status-badge";
import { TenantNav } from "@/components/tenant-nav";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { createTargetAction, deleteTargetAction, setTargetActiveAction } from "@/app/actions";
import { CircuitBreakerState, TenantStatus } from "@/lib/constants";

export const dynamic = "force-dynamic";

export default async function TargetsPage(props: { params: Promise<{ tenantId: string }> }) {
  const params = await props.params;
  const tid = encodeURIComponent(params.tenantId);
  const [tenant, targets] = await Promise.all([
    api<Tenant>(`/tenants/${tid}`),
    api<Page<Target>>(`/tenants/${tid}/targets?limit=100`),
  ]);
  return (
    <div className="space-y-6">
      <TenantNav tenantId={tenant.id} tenantName={tenant.name} active="targets" />
      <Card>
        <CardHeader>
          <CardTitle>Add delivery target</CardTitle>
          <CardDescription>
            Every delivery is SSRF-checked (DNS resolution, IP policy, pinned connection, redirect re-validation).
            Custom header values are encrypted at rest and never shown again.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ActionForm action={createTargetAction.bind(null, tenant.id)} submitLabel="Add target">
            <div className="space-y-2">
              <Label htmlFor="name">Name</Label>
              <Input id="name" name="name" required className="w-48" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="destinationUrl">Destination URL</Label>
              <Input
                id="destinationUrl"
                name="destinationUrl"
                type="url"
                required
                placeholder="https://"
                className="w-80"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="timeoutMs">Timeout (ms)</Label>
              <Input
                id="timeoutMs"
                name="timeoutMs"
                type="number"
                min={100}
                max={60000}
                defaultValue={15000}
                className="w-32"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="headerName">Header (optional)</Label>
              <Input id="headerName" name="headerName" placeholder="Authorization" className="w-40" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="headerValue">Header value</Label>
              <Input id="headerValue" name="headerValue" type="password" autoComplete="off" className="w-48" />
            </div>
          </ActionForm>
        </CardContent>
      </Card>
      <Card>
        <CardContent className="pt-6">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Destination</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Circuit</TableHead>
                <TableHead>Secret headers</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {targets.items.map((t) => (
                <TableRow key={t.id}>
                  <TableCell className="font-medium">{t.name}</TableCell>
                  <TableCell className="max-w-xs truncate font-mono text-xs">{t.destinationUrl}</TableCell>
                  <TableCell>
                    <StatusBadge value={t.active ? TenantStatus.Active : TenantStatus.Suspended} />
                  </TableCell>
                  <TableCell>
                    <StatusBadge value={t.circuitBreaker?.state ?? CircuitBreakerState.Closed} />
                  </TableCell>
                  <TableCell>{t.hasCustomHeaders ? "configured" : "—"}</TableCell>
                  <TableCell className="flex justify-end gap-2">
                    <form action={setTargetActiveAction.bind(null, tenant.id, t.id, !t.active)}>
                      <Button size="sm" variant="outline">
                        {t.active ? "Disable" : "Enable"}
                      </Button>
                    </form>
                    <form action={deleteTargetAction.bind(null, tenant.id, t.id)}>
                      <Button size="sm" variant="destructive">
                        Delete
                      </Button>
                    </form>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
