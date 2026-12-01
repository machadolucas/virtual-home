import Link from "next/link";
import { getDb } from "@/db/client";
import { ProviderContactLink } from "@/features/providers/ProviderContactLink";
import { requireSessionPage } from "@/server/auth/session";
import { listProviders } from "@/server/services/providers";
import { Badge, Button, EmptyState, Input, Panel, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";

export const metadata = { title: "Providers" };

export default async function ProvidersPage({ searchParams }: { searchParams: Promise<{ q?: string; archived?: string }> }) {
  await requireSessionPage("/providers");
  const { q = "", archived } = await searchParams;
  const includeArchived = archived === "1";
  const query = q.trim().toLocaleLowerCase();
  const providers = listProviders(getDb().db, includeArchived).filter((row) =>
    [row.name, row.trade, row.contactName, row.phone, row.email].some((value) => value?.toLocaleLowerCase().includes(query)),
  );
  return (
    <PageScroll>
      <PageHeader title="Providers" description="People and companies who help care for the house."
        actions={<Link href="/providers/new" className={buttonClasses({ size: "sm" })}>Add provider</Link>} />
      <form key={q} className="mb-4 flex flex-wrap items-center gap-2">
        <Input type="search" name="q" aria-label="Find a provider" placeholder="Name, trade or contact…" defaultValue={q} />
        <Button type="submit" size="sm" variant="secondary">Search</Button>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="archived" value="1" defaultChecked={includeArchived} />Include archived</label>
      </form>
      {providers.length ? (
        <Panel>
          <ul className="divide-y divide-line">
            {providers.map((row) => (
              <li key={row.id} className="space-y-1 py-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Link href={`/providers/${row.id}`} className="break-words font-medium text-accent-text hover:underline">{row.name}</Link>
                  {row.isPreferred && <Badge>Preferred</Badge>}
                  {row.archivedAtMs !== null && <Badge>Archived</Badge>}
                </div>
                {(row.trade || row.contactName) && <p className="text-sm text-ink-2">{[row.trade, row.contactName].filter(Boolean).join(" · ")}</p>}
                {(row.phone || row.email) && (
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                    {row.phone && <ProviderContactLink kind="phone" value={row.phone} providerName={row.name} />}
                    {row.email && <ProviderContactLink kind="email" value={row.email} providerName={row.name} />}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Panel>
      ) : query ? (
        <EmptyState title="No matching providers" description="Try another name, trade or contact detail."
          actions={<Link href={includeArchived ? "/providers?archived=1" : "/providers"} className={buttonClasses({ variant: "secondary" })}>Clear search</Link>} />
      ) : (
        <EmptyState title={includeArchived ? "No providers yet" : "No active providers"}
          description={includeArchived ? "Add a tradesperson or company to keep their contact details here." : "Add a tradesperson or company, or include archived providers to find a past contact."} />
      )}
    </PageScroll>
  );
}
