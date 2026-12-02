import Link from "next/link";
import { requireSessionPage } from "@/server/auth/session";
import { getDb } from "@/db/client";
import { readNameChanges } from "@/server/queries/ha/registry";
import { householdTimezone } from "@/server/queries/settings/household";
import { formatInstant } from "@/features/maintenance/dueDate";
import { PageHeader } from "@/ui/shell";

export const metadata = { title: "Home Assistant name changes" };

export default async function NameChanges({ searchParams }: { searchParams: Promise<{ page?: string | string[] }> }) {
  await requireSessionPage("/settings/home-assistant/name-changes");
  const { page: rawPage } = await searchParams;
  const page = typeof rawPage === "string" && /^\d{1,7}$/.test(rawPage) ? Math.max(1, Number(rawPage)) : 1;
  const db = getDb().db;
  const history = readNameChanges(db, page);
  const tz = householdTimezone(db);
  return <section aria-label="Home Assistant name changes" className="space-y-3">
    <Link href="/settings/home-assistant#device-import" className="text-sm text-accent-text underline">Back to Home Assistant</Link>
    <PageHeader title="Home Assistant name changes" description="Virtual Home follows these changes automatically." />
    {history.total === 0 ? <p className="text-sm text-ink-2">No name changes recorded yet.</p> : <>
      <p className="text-sm text-ink-2">{history.total} recorded {history.total === 1 ? "change" : "changes"}</p>
      <ul className="divide-y divide-line">{history.changes.map(change => <li key={change.id} className="space-y-1 py-3">
        <p className="font-medium [overflow-wrap:anywhere]">{change.current}</p>
        <p className="text-sm text-ink-2 [overflow-wrap:anywhere]">Previously {change.previous}</p>
        <time dateTime={new Date(change.atMs).toISOString()} className="text-xs text-ink-3">{formatInstant(change.atMs, tz)}</time>
      </li>)}</ul>
      {history.pages > 1 && <nav aria-label="Name change pages" className="flex items-center gap-4 text-sm">
        {history.page > 1 && <Link className="py-2 text-accent-text underline" href={`/settings/home-assistant/name-changes?page=${history.page - 1}`}>Newer changes</Link>}
        <span>Page {history.page} of {history.pages}</span>
        {history.page < history.pages && <Link className="py-2 text-accent-text underline" href={`/settings/home-assistant/name-changes?page=${history.page + 1}`}>Older changes</Link>}
      </nav>}
    </>}
  </section>;
}
