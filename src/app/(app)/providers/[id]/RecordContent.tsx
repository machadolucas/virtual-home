import Link from "next/link";
import { providerPaperwork } from "@/server/queries/documents";
import { desc, eq } from "drizzle-orm";
import { householdTimezone } from "@/server/queries/settings/household";
import { completionLinkFields, describeCompletionLink } from "@/server/queries/maintenance/completionLinks";
import { getDb } from "@/db/client";
import { completion, maintenanceOccurrence, maintenancePlan, serviceBooking, serviceProvider } from "@/db/schema";
import { requireSessionPage } from "@/server/auth/session";
import { ProviderContactLink } from "@/features/providers/ProviderContactLink";
import { ProviderBack } from "@/features/providers/ProviderBack";
import { ProviderDetails } from "@/features/providers/ProviderDetails";
import { ArchiveProvider } from "@/features/providers/ArchiveProvider";
import { Badge, Panel } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
export const metadata = { title: "Provider" };
export default async function ProviderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ edit?: string }> }) {
  const { id } = await params;
  await requireSessionPage(`/providers/${id}`);
  const db = getDb().db, provider = db.select().from(serviceProvider).where(eq(serviceProvider.id, id)).get();
  if (!provider) return <PageScroll><ProviderBack /><p role="status">This record is unavailable. It may have been removed.</p></PageScroll>;
  const plans = db.select().from(maintenancePlan).where(eq(maintenancePlan.defaultProviderId, id)).all();
  const bookings = db.select({ id: serviceBooking.id, occurrenceId: serviceBooking.occurrenceId, status: serviceBooking.status, date: serviceBooking.scheduledLocalDate, title: maintenanceOccurrence.title }).from(serviceBooking).leftJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, serviceBooking.occurrenceId)).where(eq(serviceBooking.providerId, id)).orderBy(desc(serviceBooking.createdAtMs)).all();
  const tz = householdTimezone(db);
  const work = db.select(completionLinkFields).from(completion).innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, completion.occurrenceId)).where(eq(completion.performedByProviderId, id)).orderBy(desc(completion.completedAtMs)).all().map(row => ({ ...row, ...describeCompletionLink(row, tz) }));
  const documents = providerPaperwork(db, id);
  const edit = (await searchParams).edit === "1";
  const { name, trade, contactName, phone, email, website, address, vatId, notes, isPreferred } = provider;
  const contact = { name, trade, contactName, phone, email, website, address, vatId, notes, isPreferred };
  return <PageScroll><PageHeader eyebrow={<ProviderBack />} title={provider.name} description={provider.trade ?? undefined} actions={<ArchiveProvider providerId={id} archived={provider.archivedAtMs !== null} />} />
    <ProviderDetails providerId={id} initial={contact} initialEditing={edit}>{provider.archivedAtMs !== null && <Badge>Archived</Badge>}{provider.isPreferred && <Badge>Preferred</Badge>}<dl className="grid gap-3 sm:grid-cols-2 mt-3">{[["Contact person", provider.contactName], ["Phone", provider.phone], ["Email", provider.email], ["Website", provider.website], ["Address", provider.address], ["Business / VAT number", provider.vatId]].map(([label, value]) => value && <div key={label}><dt className="text-xs text-ink-3">{label}</dt><dd className="text-sm break-words">{label === "Phone" ? <ProviderContactLink kind="phone" value={value} /> : label === "Email" ? <ProviderContactLink kind="email" value={value} /> : label === "Website" && /^https?:\/\//i.test(value) ? <a href={value} target="_blank" rel="noopener noreferrer">{value}</a> : value}</dd></div>)}</dl>{provider.notes && <p className="mt-4 whitespace-pre-wrap text-sm">{provider.notes}</p>}</ProviderDetails>
    <Panel title="Maintenance plans">{plans.length ? <ul className="space-y-2">{plans.map((p) => <li key={p.id}><Link className="text-accent-text hover:underline" href={`/plans/${p.id}`}>{p.title}</Link></li>)}</ul> : <p className="text-sm text-ink-2">No plans use this provider by default.</p>}</Panel>
    <Panel title="Bookings"><ul className="divide-y divide-line">{bookings.map((b) => <li key={b.id} id={`booking-${b.id}`} className="py-2 text-sm">{b.occurrenceId ? <Link className="text-accent-text hover:underline" href={`/tasks/${b.occurrenceId}`}>{b.title ?? "Booking"}</Link> : "Booking"}<span className="text-ink-2"> · {b.date ?? "Date not agreed"} · {b.status.replaceAll("_", " ")}</span></li>)}</ul>{!bookings.length && <p className="text-sm text-ink-2">No bookings recorded.</p>}</Panel>
    <Panel title="Completed work"><ul className="divide-y divide-line">{work.map((w) => <li key={w.id} className="py-2 text-sm"><Link className="text-accent-text hover:underline" href={w.href}>{w.title}</Link> · {w.when} · {w.status}</li>)}</ul>{!work.length && <p className="text-sm text-ink-2">No completed work recorded.</p>}</Panel>
    <Panel title="Service documents"><ul className="space-y-2">{documents.map((d) => <li key={d.id}><Link className="text-accent-text hover:underline" href={`/documents/${d.id}`}>{d.name}</Link><span className="text-sm text-ink-2"> · {d.relation}</span></li>)}</ul>{!documents.length && <p className="text-sm text-ink-2">No service documents linked.</p>}</Panel>
  </PageScroll>;
}
