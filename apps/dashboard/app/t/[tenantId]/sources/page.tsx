import { api } from "@/lib/api";
import type { Page, Source, Tenant } from "@/lib/types";
import { formatDate } from "@/lib/utils";
import { ActionForm } from "@/components/action-form";
import { StatusBadge } from "@/components/status-badge";
import { TenantNav } from "@/components/tenant-nav";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiBaseUrl } from "@/lib/api";
import { createSourceAction } from "@/app/actions";
import { TenantStatus } from "@/lib/constants";

export const dynamic = "force-dynamic";

export default async function SourcesPage(props: { params: Promise<{ tenantId: string }> }) {
  const params = await props.params;
  const tid = encodeURIComponent(params.tenantId);
  const [tenant, sources] = await Promise.all([
    api<Tenant>(`/tenants/${tid}`),
    api<Page<Source>>(`/tenants/${tid}/sources?limit=100`),
  ]);
  const publicBase = process.env.PULSEHOOK_PUBLIC_API_URL ?? apiBaseUrl();
  return (
    <div className="space-y-6">
      <TenantNav tenantId={tenant.id} tenantName={tenant.name} active="sources" />
      <Card>
        <CardHeader>
          <CardTitle>Register webhook source</CardTitle>
          <CardDescription>A random signing secret is generated and displayed exactly once.</CardDescription>
        </CardHeader>
        <CardContent>
          <ActionForm action={createSourceAction.bind(null, tenant.id)} submitLabel="Register">
            <div className="space-y-2">
              <Label htmlFor="provider">Provider</Label>
              <select
                id="provider"
                name="provider"
                className="flex h-10 w-40 rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="github">GitHub</option>
                <option value="stripe">Stripe</option>
                <option value="shopify">Shopify</option>
                <option value="generic">Generic HMAC</option>
              </select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="name">Name</Label>
              <Input id="name" name="name" required className="w-56" />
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
                <TableHead>Provider</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Ingest URL</TableHead>
                <TableHead>Created</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sources.items.map((s) => (
                <TableRow key={s.id}>
                  <TableCell className="font-medium">{s.name}</TableCell>
                  <TableCell>{s.provider}</TableCell>
                  <TableCell>
                    <StatusBadge value={s.active ? TenantStatus.Active : TenantStatus.Suspended} />
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {publicBase}/api/v1/webhooks/ingest/{tenant.id}?source={s.id}
                  </TableCell>
                  <TableCell>{formatDate(s.createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
