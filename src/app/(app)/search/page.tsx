import type { Route } from "next";
import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { getDb } from "@/db/client";
import { requireSessionPage } from "@/server/auth/session";
import { isSearchGroupKind, SEARCH_GROUP_LABELS, searchRecords, type SearchGroupKind } from "@/server/queries/search";
import { EmptyState, Panel, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { SearchResultsForm } from "@/ui/shell/SearchResultsForm";

export const metadata = { title: "Search" };
const PAGE_SIZE = 25;
const PREVIEW_SIZE = 4;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function resultsHref(q: string, kind?: SearchGroupKind, page = 1): Route {
  const params = new URLSearchParams({ q });
  if (kind) params.set("kind", kind);
  if (page > 1) params.set("page", String(page));
  return `/search?${params}`;
}

export default async function SearchPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireSessionPage("/search");
  const params = await searchParams;
  const q = (first(params.q) ?? "").trim().slice(0, 200);
  const category = first(params.kind);
  const kind = isSearchGroupKind(category) ? category : undefined;
  const requestedPage = Number(first(params.page));
  const page = kind && Number.isSafeInteger(requestedPage) && requestedPage > 1 &&
    Number.isSafeInteger((requestedPage - 1) * PAGE_SIZE) ? requestedPage : 1;
  const groups = searchRecords(getDb().db, q, {
    kind,
    limit: kind ? PAGE_SIZE : PREVIEW_SIZE,
    offset: kind ? (page - 1) * PAGE_SIZE : 0,
  });

  return (
    <PageScroll>
      <PageHeader title="Search" description="Find a record by name, room, route, model number or words in a document." />
      <SearchResultsForm query={q} kind={kind}>
        {kind ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <Link href={resultsHref(q)} className="inline-flex min-h-9 items-center gap-1 text-accent-text underline underline-offset-4">
              <ArrowLeft aria-hidden="true" className="size-4" /> All result types
            </Link>
            <span className="text-ink-2">Searching {SEARCH_GROUP_LABELS[kind].toLowerCase()}</span>
          </div>
        ) : groups.length > 2 && (
          <nav aria-label="Narrow results" className="flex flex-wrap items-center gap-1.5">
            {groups.map(group => (
              <Link key={group.kind} href={resultsHref(q, group.kind)} className={buttonClasses({ variant: "secondary", size: "sm" })}>
                {group.label}
              </Link>
            ))}
          </nav>
        )}

        {groups.length === 0 && (
          <EmptyState
            title={q.length < 2 ? "Enter at least two characters" : page > 1 ? "No results on this page" : "No matches"}
            description={q.length < 2 ? undefined : page > 1 ? "Results may have changed since you opened this page." : "Try a room, a shorter name or a model number."}
            actions={page > 1 && kind ? (
              <Link href={resultsHref(q, kind)} className={buttonClasses({ variant: "secondary" })}>First page of results</Link>
            ) : undefined}
          />
        )}

        <div className={groups.length > 1 ? "grid items-start gap-4 xl:grid-cols-2" : "space-y-4"}>
          {groups.map(group => (
            <Panel
              key={group.kind}
              title={group.label}
              flush
              footer={kind ? ((page > 1 || group.hasMore) && (
                <nav aria-label={`${group.label} pages`} className="flex items-center justify-between gap-3">
                  {page > 1 && <Link href={resultsHref(q, kind, page - 1)} className={buttonClasses({ size: "sm", variant: "ghost" })}>Previous</Link>}
                  <span>Page {page}</span>
                  {group.hasMore && <Link href={resultsHref(q, kind, page + 1)} className={buttonClasses({ size: "sm", variant: "ghost" })}>Next</Link>}
                </nav>
              )) : group.hasMore && (
                <Link href={resultsHref(q, group.kind)} className="inline-flex min-h-9 items-center gap-1.5 text-sm font-medium text-accent-text underline-offset-4 hover:underline">
                  View all {group.label.toLowerCase()} <ArrowRight aria-hidden="true" className="size-4" />
                </Link>
              )}
            >
              <ul className="divide-y divide-line">
                {group.hits.map(hit => (
                  <li key={hit.id} className={hit.alternate ? "grid grid-cols-[minmax(0,1fr)_auto]" : undefined}>
                    <Link href={hit.href as Route} prefetch={false} className="block min-h-11 [overflow-wrap:anywhere] px-4 py-2.5 hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                      <span className="text-sm font-semibold text-ink">{hit.label}</span>
                      {hit.secondary && <span className="mt-0.5 block text-xs leading-5 text-ink-2">{hit.secondary}</span>}
                    </Link>
                    {hit.alternate && (
                      <Link href={hit.alternate.href as Route} prefetch={false} aria-label={hit.alternate.label}
                        className="inline-flex min-h-11 items-center px-4 text-sm font-medium text-accent-text underline-offset-4 hover:bg-surface-2 hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                        {hit.alternate.text}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            </Panel>
          ))}
        </div>
      </SearchResultsForm>
    </PageScroll>
  );
}
