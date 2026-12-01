import type { Route } from "next";
import Form from "next/form";
import Link from "next/link";
import { getDb } from "@/db/client";
import { DocumentThumbnail } from "@/features/documents/DocumentViewer";
import { LibraryControls } from "@/features/documents/LibraryControls";
import { requireSessionPage } from "@/server/auth/session";
import { readDocumentLibrary } from "@/server/queries/documents";
import { Badge, Button, EmptyState } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";

function firstValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function libraryHref(query: string, manuals: boolean, page = 1): Route {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (manuals) params.set("category", "manuals");
  if (page > 1) params.set("page", String(page));
  const search = params.toString();
  return search ? `/documents?${search}` : "/documents";
}

export default async function DocumentsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireSessionPage("/documents");
  const params = await searchParams;
  const query = firstValue(params.q)?.trim().slice(0, 200) ?? "";
  const manualsOnly = firstValue(params.category) === "manuals";
  const requestedPage = Number.parseInt(firstValue(params.page) ?? "1", 10) || 1;
  const db = getDb().db;
  const { rows, total, page, lastPage } = readDocumentLibrary(db, { query, manualsOnly, page: requestedPage });

  return (
    <PageScroll>
      <PageHeader title="Documents" description="Manuals, photos, invoices and service records." />
      <nav aria-label="Document categories" className="flex flex-wrap gap-2 text-sm">
        {([false, true] as const).map((manuals) => (
          <Link
            key={String(manuals)}
            href={libraryHref(query, manuals)}
            aria-current={manualsOnly === manuals ? "page" : undefined}
            className={manualsOnly === manuals
              ? "rounded-md bg-surface-3 px-3 py-2 font-semibold text-ink"
              : "rounded-md px-3 py-2 text-accent-text hover:bg-surface-2"}
          >
            {manuals ? "Manuals" : "All documents"}
          </Link>
        ))}
      </nav>
      <LibraryControls key={manualsOnly ? "manuals" : "all"} manualsOnly={manualsOnly} />
      <Form action="/documents" scroll={false} className="flex flex-wrap gap-2">
        {manualsOnly ? <input type="hidden" name="category" value="manuals" /> : null}
        <input
          key={query}
          name="q"
          aria-label="Search documents"
          defaultValue={query}
          maxLength={200}
          placeholder="Search title, equipment or PDF text"
          className="min-h-11 min-w-0 flex-1 rounded-md border border-line bg-surface px-3"
        />
        <Button type="submit" variant="secondary">Search</Button>
      </Form>
      {rows.length ? (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {rows.map((row) => (
            <li key={row.id}>
              <Link href={row.matchPage ? `/documents/${row.id}?page=${row.matchPage}` : `/documents/${row.id}`} className="flow-root p-3 hover:bg-surface-2">
                {row.file ? (
                  <span className="float-left mr-3 block w-24"><DocumentThumbnail document={row.file} /></span>
                ) : null}
                <span className="font-medium">{row.name}</span>
                {row.manual ? <Badge tone="neutral" size="sm" className="ml-2">Manual</Badge> : null}
                <p className="truncate text-sm text-ink-3">{row.info}{row.matchPage ? ` · Match on page ${row.matchPage}` : ""}</p>
                {row.equipmentNames?.length ? (
                  <p className="text-sm text-ink-3">Equipment: {row.equipmentNames.join(", ")}</p>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
      ) : query ? (
        <EmptyState
          title={manualsOnly ? "No matching manuals" : "No matching documents"}
          actions={<Link href={libraryHref("", manualsOnly)} className="text-accent-text underline">Clear search</Link>}
        />
      ) : manualsOnly ? (
        <EmptyState
          title="No manuals yet"
          description="Upload a PDF or a photo of the instructions. You can link it to equipment after uploading."
        />
      ) : (
        <EmptyState
          title="No documents yet"
          description="Upload a manual or photo, or create a service record."
        />
      )}
      {total > 0 ? (
        <nav aria-label="Document pages" className="flex flex-wrap gap-4">
          {page > 1 ? <Link href={libraryHref(query, manualsOnly, page - 1)}>Previous</Link> : null}
          <span>{total} {total === 1 ? "document" : "documents"}</span>
          {page < lastPage ? <Link href={libraryHref(query, manualsOnly, page + 1)}>Next</Link> : null}
        </nav>
      ) : null}
    </PageScroll>
  );
}
