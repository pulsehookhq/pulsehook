import Link from "next/link";
import { api } from "@/lib/api";
import type { Page, Tenant } from "@/lib/types";
import { formatDate } from "@/lib/utils";
import { ActionForm } from "@/components/action-form";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { createTenantAction, setTenantStatusAction } from "../actions";
import { TenantStatus } from "@/lib/constants";

export const dynamic = "force-dynamic";

export default async function TenantsPage(props: { searchParams: Promise<{ cursor?: string }> }) {
  const searchParams = await props.searchParams;
  const qs = searchParams.cursor ? `&cursor=${encodeURIComponent(searchParams.cursor)}` : "";
  const tenants = await api<Page<Tenant>>(`/tenants?limit=50${qs}`);
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Tenant management</h1>
      <Card>
        <CardHeader>
          <CardTitle>Create tenant</CardTitle>
        </CardHeader>
        <CardContent>
          <ActionForm action={createTenantAction} submitLabel="Create">
            <div className="space-y-2">
              <Label htmlFor="name">Name</Label>
              <Input id="name" name="name" required maxLength={200} className="w-72" />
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
                <TableHead>ID</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Created</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {tenants.items.map((t) => (
                <TableRow key={t.id}>
                  <TableCell>
                    <Link href={`/t/${t.id}/events`} className="font-medium hover:underline">
                      {t.name}
                    </Link>
                  </TableCell>
                  <TableCell className="font-mono text-xs">{t.id}</TableCell>
                  <TableCell>
                    <StatusBadge value={t.status} />
                  </TableCell>
                  <TableCell>{formatDate(t.createdAt)}</TableCell>
                  <TableCell className="text-right">
                    <form
                      action={setTenantStatusAction.bind(
                        null,
                        t.id,
                        t.status === TenantStatus.Active ? TenantStatus.Suspended : TenantStatus.Active,
                      )}
                    >
                      <Button size="sm" variant={t.status === TenantStatus.Active ? "outline" : "secondary"}>
                        {t.status === TenantStatus.Active ? "Suspend" : "Reactivate"}
                      </Button>
                    </form>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {tenants.nextCursor && (
            <Link
              className="mt-4 inline-block text-sm underline"
              href={`/tenants?cursor=${encodeURIComponent(tenants.nextCursor)}`}
            >
              Next page →
            </Link>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
