import Link from "next/link";

const TABS = [
  { href: "events", label: "Events" },
  { href: "targets", label: "Delivery targets" },
  { href: "sources", label: "Webhook sources" },
  { href: "dlq", label: "Dead-letter queue" },
];

export function TenantNav({ tenantId, tenantName, active }: { tenantId: string; tenantName: string; active: string }) {
  return (
    <div className="mb-6 space-y-3">
      <p className="text-sm text-muted-foreground">
        <Link href="/tenants" className="hover:underline">
          Tenants
        </Link>{" "}
        / <span className="font-medium text-foreground">{tenantName}</span>
      </p>
      <nav className="flex gap-1 border-b">
        {TABS.map((t) => (
          <Link
            key={t.href}
            href={`/t/${tenantId}/${t.href}`}
            className={`-mb-px border-b-2 px-3 py-2 text-sm ${
              active === t.href
                ? "border-primary font-medium"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {t.label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
