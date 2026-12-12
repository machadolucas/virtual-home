import Link from "next/link";
import { ChevronRight, FileText } from "lucide-react";
import { getDb } from "@/db/client";
import { DocumentThumbnail } from "@/features/documents/DocumentViewer";
import { DocumentLibrarySearch } from "@/features/documents/DocumentLibrarySearch";
import { documentHitHref, libraryCategories, libraryHref, readDrawingType, type LibraryCategory } from "@/features/documents/libraryCategory";
import { LibraryControls } from "@/features/documents/LibraryControls";
import { requireSessionPage } from "@/server/auth/session";
import { readDocumentLibrary } from "@/server/queries/documents";
import { Badge, EmptyState } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";

function firstValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export default async function DocumentsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSessionPage("/documents");
  const params = await searchParams;
  const query = firstValue(params.q)?.trim().slice(0, 200) ?? "";
  const requested = firstValue(params.category);
  const category = requested === "manuals" || requested === "service" || requested === "house" ? requested : "all";
  const drawing = category === "house" ? readDrawingType(params.drawing) : undefined;
  const requestedPage = Number.parseInt(firstValue(params.page) ?? "1", 10) || 1;
  const db = getDb().db;
  const { rows, total, page, lastPage } = readDocumentLibrary(db, { query, manualsOnly: category === "manuals", serviceOnly: category === "service", houseOnly: category === "house", drawing, page: requestedPage });

  const resultType = category === "house" ? "house document" : category === "service" ? "service record" : category === "manuals" ? "manual" : "document";

  return (
    <PageScroll>
      <PageHeader title="Documents" description="Plans, manuals and service records." />
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <nav aria-label="Document categories" className="mr-auto grid w-full grid-cols-2 gap-1 rounded-lg bg-surface-2 p-1 text-center text-sm sm:flex sm:w-auto sm:flex-wrap">
            {(Object.keys(libraryCategories) as LibraryCategory[]).map(item => (
              <Link key={item} href={libraryHref(query, item, 1, drawing)}
                aria-current={category === item ? "page" : undefined}
                className={category === item
                  ? "flex min-h-11 items-center justify-center rounded-md bg-surface px-2 py-1 md:min-h-9 font-semibold text-ink shadow-sm ring-1 ring-line"
                  : "flex min-h-11 items-center justify-center rounded-md px-2 py-1 text-ink-2 md:min-h-9 hover:bg-surface hover:text-ink"}>
                {libraryCategories[item]}
              </Link>
            ))}
          </nav>
          <LibraryControls key={category} category={category} accountId={session.user.id} drawing={drawing} />
        </div>
        <DocumentLibrarySearch query={query} category={category} drawing={drawing} />
      </div>
      {total > 0 && <div className="flex items-center justify-between gap-2 text-sm text-ink-2">
        <span>{total} {resultType}{total === 1 ? "" : "s"}</span>
        {query && <Link href={libraryHref("", category, 1, drawing)} className="text-accent-text underline">Clear search</Link>}
      </div>}
      {rows.length ? (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {rows.map((row) => (
            <li key={row.id}>
              <Link href={documentHitHref(row.id, row.matchPage ?? null, query)} className="group flex items-center gap-3 px-3 py-2.5 hover:bg-surface-2">
                {row.file
                  ? <div className="w-12 shrink-0 md:w-14"><DocumentThumbnail list document={row.file} page={row.matchPage} /></div>
                  : <FileText aria-hidden="true" className="size-5 shrink-0 text-ink-3" />}
                <div className="min-w-0 flex-1">
                  <span className="block text-sm font-medium leading-5 [overflow-wrap:anywhere] group-hover:underline md:text-base">{row.name}</span>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                    {row.manual && <Badge tone="neutral" size="sm">Manual</Badge>}
                    {row.info && <span className="break-words text-xs text-ink-3 md:text-sm">{row.info}{row.matchPage ? ` · Match on page ${row.matchPage}` : ""}</span>}
                  </div>
                  {row.equipmentNames?.length ? <p className="break-words text-sm text-ink-3">Equipment: {row.equipmentNames.join(", ")}</p> : null}
                </div>
                <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
              </Link>
            </li>
          ))}
        </ul>
      ) : query || drawing ? (
        <EmptyState
          title={`No matching ${resultType}s`}
          actions={query
            ? <Link href={libraryHref("", category, 1, drawing)} className="text-accent-text underline">Clear search</Link>
            : <Link href={libraryHref("", category)} className="text-accent-text underline">Show all drawing types</Link>}
        />
      ) : category === "house" ? (
        <EmptyState title="No house documents yet" description="Upload a floor plan, electrical diagram or other house document as a PDF or image." />
      ) : category === "service" ? (
        <EmptyState title="No service records yet" description="Keep an invoice, quote or report with the equipment or work it belongs to." />
      ) : category === "manuals" ? (
        <EmptyState
          title="No manuals yet"
          description="Upload a PDF or a photo of the instructions. You can link it to equipment after uploading."
        />
      ) : (
        <EmptyState
          title="No documents yet"
          description="Upload a PDF or image, or create a service record."
        />
      )}
      {lastPage > 1 ? (
        <nav aria-label="Document pages" className="flex flex-wrap gap-4">
          {page > 1 ? <Link href={libraryHref(query, category, page - 1, drawing)}>Previous</Link> : null}
          <span>Page {page} of {lastPage}</span>
          {page < lastPage ? <Link href={libraryHref(query, category, page + 1, drawing)}>Next</Link> : null}
        </nav>
      ) : null}
    </PageScroll>
  );
}
