import { RepeatWorkLink } from "@/features/maintenance/RepeatWorkLink";
import { readRepeatWork } from "@/server/queries/maintenance/repeatWork";
import { VisitPaperwork } from "@/features/documents/VisitPaperwork";
import type { Route } from "next";
import { DocumentLink } from "@/features/documents/DocumentViewer";
import { AddToProject } from "@/features/projects/AddToProject";
import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { ChevronDown, Download, ScrollText } from "lucide-react";
import { requireSessionPage } from "@/server/auth/session";
import { Badge, EmptyState, Panel, buttonClasses, cn } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { formatDate, formatInstant, formatMinutes } from "@/features/maintenance/dueDate";
import { formatQty } from "@/features/maintenance/materials";
import { recordedOutcome, recordedWhen, recordedWho } from "@/features/maintenance/recordedWork";
import { HistoryFilters } from "@/features/maintenance/HistoryFilters";
import { TargetName } from "@/features/maintenance/TargetName";
import { loadMembers, maintenanceContext } from "@/server/queries/maintenance/context";
import {
  loadHistory,
  loadHistoryTargets,
  historyFilterQuery,
  parseHistoryFilters,
  type HistoryRow,
} from "@/server/queries/maintenance/history";

export const metadata: Metadata = { title: "History" };

const TYPE_BADGE: Record<HistoryRow["type"], { label: string; tone: "ok" | "unknown" | "blocked" | "overdue" }> = {
  completions: { label: "Completed", tone: "ok" },
  voided: { label: "Voided", tone: "overdue" },
  skipped: { label: "Skipped", tone: "unknown" },
  cancelled: { label: "Cancelled", tone: "unknown" },
  bookings: { label: "Booking", tone: "blocked" },
};

/**
 * What was actually done — and, just as importantly, what was *not*.
 *
 * Skips, cancellations and voided completions are rows in the same table as completions, labelled
 * for what they are. That is the whole point: a schedule anchor from setup is not a completion, a
 * booking is not a completion, and a voided completion is a visible correction rather than a
 * deletion (AGENTS.md rule 6, §5.4).
 */
export default async function HistoryPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const search = await props.searchParams;
  const session = await requireSessionPage("/history");
  const { db, tz } = maintenanceContext(session.user.id);

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (Array.isArray(value)) for (const entry of value) params.append(key, entry);
    else if (value !== undefined) params.set(key, value);
  }
  const filters = parseHistoryFilters(params);
  const listQuery = historyFilterQuery(search);
  const targets = filters.completionId ? [] : loadHistoryTargets(db, filters.target);
  const members = loadMembers(db, { includeInactive: true });
  const rows = loadHistory(db, filters).map((row) => {
    const badge = TYPE_BADGE[row.type];
    return {
      ...row,
      label: row.outcome === null ? badge.label : recordedOutcome(row.outcome, row.voidedAtMs),
      tone: row.type === "completions" && row.outcome !== "done" ? "neutral" as const : badge.tone,
      when: row.precision !== null ? recordedWhen(row.precision, row.date, row.atMs, tz)
        : row.date ? formatDate(row.date) : "No date agreed",
      who: row.outcome !== null ? recordedWho(members, row.actorUserId, row.actorProviderName, row.recordedByUserId)
        : row.actorProviderName ?? members.find((member) => member.id === row.actorUserId)?.name,
    };
  });

  const receipt = filters.completionId && rows[0]?.id === filters.completionId ? rows[0] : null;
  return (
    <PageScroll>
      <PageHeader
        title={filters.completionId ? rows[0]?.title ?? "Completion unavailable" : "History"}
        actions={filters.completionId ? undefined : <HistoryExports />}
      />

      {filters.completionId && (
        <p className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-ink-2">
          <Link href={`/history${listQuery}` as Route} className="text-accent-text underline">
            {listQuery ? "View filtered history" : "View all history"}
          </Link>
          {rows[0]?.occurrenceId && (
            <Link href={`/tasks/${rows[0].occurrenceId}#completion-${filters.completionId}`} className="text-accent-text underline">
              Open maintenance task
            </Link>
          )}
          {rows[0]?.id === filters.completionId && <RepeatWorkLink prior={readRepeatWork(db, filters.completionId)} />}
        </p>
      )}
      {!filters.completionId && <HistoryFilters
        targets={targets}
        from={filters.from}
        to={filters.to}
        target={filters.target}
        types={filters.types}
      />}

      {rows.length === 0 ? (
        !filters.completionId && <EmptyState
          icon={<ScrollText />}
          title={listQuery ? "Nothing matches these filters" : "No history entries to show"}
          description={listQuery ? "Change or clear the filters to see other entries."
            : "Completed work, skipped tasks and bookings appear here. Filters also show cancelled plans and voided completions."}
        />
      ) : receipt ? (
        <Panel title="Recorded" footer="1 entry" actions={<AddToProject entityKind="completion" entityId={receipt.id} />}>
          <div className="space-y-3 text-sm [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Badge tone={receipt.tone} size="sm">{receipt.label}</Badge>
              <span className="vh-tnum">{receipt.when}</span>
              {receipt.isReplacement && <span className="text-ink-2">Unit replaced</span>}
            </div>
            {receipt.voidedAtMs !== null && <p className="text-overdue">
              Voided {formatInstant(receipt.voidedAtMs, tz)}{receipt.voidReason && ` · ${receipt.voidReason}`}
            </p>}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1 [&>dt]:text-ink-2">
              {receipt.target && <>
                <dt>{receipt.target.kind === "asset" ? "Equipment" : receipt.target.kind === "system" ? "System" : "Place"}</dt>
                <dd><TargetName target={receipt.target} inList />
                  {receipt.target.context && <span className="block text-xs text-ink-2">{receipt.target.context}</span>}
                </dd>
              </>}
              <dt>Who</dt><dd>{receipt.who ?? "—"}</dd>
              {receipt.effortMinutes !== null && <><dt>Time spent</dt><dd>{formatMinutes(receipt.effortMinutes)}</dd></>}
            </dl>
            {receipt.reason && <p>{receipt.reason}</p>}
            {receipt.notes && <p className="whitespace-pre-wrap">{receipt.notes}</p>}
            {receipt.materials.length > 0 && <div className="border-t border-line pt-3">
              <h3 className="font-medium">Supplies</h3>
              <ul aria-label="Recorded supplies" className="divide-y divide-line">
                {receipt.materials.map((line, index) => (
                  <li key={`${line.partId}:${index}`} className="flex flex-wrap items-center justify-between gap-x-3">
                    <Link href={`/supplies/${encodeURIComponent(line.partId)}`} prefetch={false}
                      className="inline-flex min-h-11 items-center text-accent-text underline decoration-line-strong underline-offset-2 md:min-h-9">
                      {line.partName}
                    </Link>
                    <span className="vh-tnum">{formatQty(line.actualQtyMilli, line.unit)}</span>
                    {line.shortfallMilli > 0 && <p className="w-full pb-1 text-xs text-ink-2">
                      {formatQty(line.shortfallMilli, line.unit)} short · {line.resolution.replace(/_/g, " ")}
                    </p>}
                  </li>
                ))}
              </ul>
            </div>}
            {!!receipt.photoIds.length && <div className="flex flex-wrap gap-2">
              {receipt.photoIds.map((id, index) => <DocumentLink key={id} document={{ id }}
                className="block overflow-hidden rounded-md border border-line focus-visible:outline-2 focus-visible:outline-ring">
                <Image src={`/api/attachments/${id}`} alt={`Photo ${index + 1} attached to this entry`} width={72} height={72}
                  unoptimized className="size-[72px] object-cover" />
              </DocumentLink>)}
            </div>}
          </div>
        </Panel>
      ) : (
        <Panel
          title="Recorded"
          flush
          footer={`${rows.length} ${rows.length === 1 ? "entry" : "entries"}${rows.length === 300 ? " (showing the most recent 300)" : ""}`}
        >
          <ul className="divide-y divide-line md:hidden">{rows.map((row) => <li key={`${row.type}-${row.id}`} className="p-4"><div className="flex items-center justify-between gap-2"><Badge tone={row.tone} size="sm">{row.label}</Badge><time className="text-xs text-ink-3">{row.when}</time></div><p className="mt-2 font-medium">{row.occurrenceId ? <Link href={(row.type === "completions" || row.type === "voided" ? `/history/completions/${row.id}${listQuery}` : `/tasks/${row.occurrenceId}`) as Route} className="text-accent-text">{row.title}</Link> : row.title}</p><p className="mt-1 text-sm text-ink-2">{[row.who, row.target?.name].filter(Boolean).join(" · ")}</p><details className="mt-2 text-sm"><summary className="cursor-pointer py-2 text-ink-2">Entry details</summary><div className="space-y-2 pb-2">{row.bookingStatus && <p>Booking: {row.bookingStatus.replaceAll("_", " ")}</p>}{row.voidReason && <p className="text-overdue">Voided: {row.voidReason}</p>}{row.reason && <p>{row.reason}</p>}{row.notes && <p className="whitespace-pre-wrap">{row.notes}</p>}{row.effortMinutes !== null && <p>{formatMinutes(row.effortMinutes)}</p>}{row.materials.map((line, i) => <p key={i}>{line.partName} · {formatQty(line.actualQtyMilli, line.unit)}{line.shortfallMilli > 0 ? ` · ${formatQty(line.shortfallMilli, line.unit)} short` : ""}</p>)}<div className="flex flex-wrap gap-2">{row.photoIds.map((id, i) => <DocumentLink key={id} document={{id}}>Photo {i + 1}</DocumentLink>)}</div>{row.type === "completions" || row.type === "voided" ? <AddToProject entityKind="completion" entityId={row.id} /> : row.occurrenceId && <AddToProject entityKind="occurrence" entityId={row.occurrenceId} />}</div></details></li>)}</ul>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[48rem] border-collapse text-sm">
              <caption className="sr-only">Recorded maintenance history</caption>
              <thead>
                <tr className="border-b border-line bg-surface-2 text-left text-xs uppercase tracking-[0.06em] text-ink-3">
                  <th scope="col" className="px-4 py-2 font-semibold">
                    What
                  </th>
                  <th scope="col" className="px-4 py-2 font-semibold">
                    Date
                  </th>
                  <th scope="col" className="px-4 py-2 font-semibold">
                    Who
                  </th>
                  <th scope="col" className="hidden px-4 py-2 font-semibold md:table-cell">
                    Target
                  </th>
                  <th scope="col" className="hidden px-4 py-2 font-semibold md:table-cell">
                    Materials
                  </th>
                  <th scope="col" className="px-4 py-2 font-semibold">
                    Notes
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  return (
                    <tr key={`${row.type}-${row.id}`} className="border-b border-line last:border-b-0">
                      <td className="px-4 py-2.5 align-top">
                        <div className="flex flex-col gap-1">
                          <Badge tone={row.tone} size="sm">
                            {row.label}
                          </Badge>
                          {row.occurrenceId === null ? (
                            <span className="text-ink">{row.title}</span>
                          ) : (
                            <Link
                              href={(row.type === "completions" || row.type === "voided" ? `/history/completions/${row.id}${listQuery}` : `/tasks/${row.occurrenceId}`) as Route}
                              className="text-ink hover:text-accent-text hover:underline"
                            >
                              {row.title}
                            </Link>
                          )}
                          {row.type === "completions" || row.type === "voided" ? <AddToProject entityKind="completion" entityId={row.id} /> : null}
                          {row.isReplacement ? (
                            <span className="text-xs text-ink-3">the unit was replaced</span>
                          ) : null}
                          {row.bookingStatus !== null ? (
                            <span className="text-xs text-ink-3">
                              {row.bookingStatus} — a booking is not a completion
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td className="vh-tnum px-4 py-2.5 align-top text-ink-2">
                        {row.when}
                        {row.voidedAtMs !== null ? (
                          <span className="block text-xs text-overdue">
                            voided {formatInstant(row.voidedAtMs, tz)}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-2.5 align-top text-ink-2">
                        {row.who ?? "—"}
                        {formatMinutes(row.effortMinutes) === null ? null : (
                          <span className="vh-tnum block text-xs text-ink-3">
                            {formatMinutes(row.effortMinutes)}
                          </span>
                        )}
                      </td>
                      <td className="hidden px-4 py-2.5 align-top text-ink-2 md:table-cell">
                        {row.target === null ? (
                          "—"
                        ) : (
                          <>
                            {row.target.name}
                            {row.target.context === null ? null : (
                              <span className="block text-xs text-ink-3">{row.target.context}</span>
                            )}
                          </>
                        )}
                      </td>
                      <td className="vh-tnum hidden px-4 py-2.5 align-top text-ink-2 md:table-cell">
                        {row.materials.length === 0
                          ? "—"
                          : row.materials.map((line) => (
                              <span key={line.partName} className="block">
                                {line.partName} {formatQty(line.actualQtyMilli, line.unit)}
                                {line.shortfallMilli > 0
                                  ? ` (${line.resolution.replace(/_/g, " ")})`
                                  : ""}
                              </span>
                            ))}
                      </td>
                      <td className="px-4 py-2.5 align-top text-ink-2">
                        {row.voidReason !== null ? (
                          <span className="block text-overdue">{row.voidReason}</span>
                        ) : null}
                        {row.reason !== null ? <span className="block">{row.reason}</span> : null}
                        {row.notes !== null ? <span className="block">{row.notes}</span> : null}
                        {row.photoIds.length > 0 ? (
                          <span className="mt-1 flex flex-wrap gap-1">
                            {row.photoIds.map((photoId) => (
                              <DocumentLink
                                key={photoId}
                                document={{id:photoId}}
                                className="block overflow-hidden rounded-xs border border-line focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                              >
                                <Image
                                  src={`/api/attachments/${photoId}`}
                                  alt="Photo attached to this entry"
                                  width={48}
                                  height={48}
                                  unoptimized
                                  className="size-12 object-cover"
                                />
                              </DocumentLink>
                            ))}
                          </span>
                        ) : null}
                        {row.voidReason === null &&
                        row.reason === null &&
                        row.notes === null &&
                        row.photoIds.length === 0
                          ? "—"
                          : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {receipt && (
        <VisitPaperwork db={db} accountId={session.user.id} visit={{ type: "completion", id: receipt.id }} readOnly={receipt.voidedAtMs !== null} />
      )}
      {filters.completionId && <HistoryExports />}
    </PageScroll>
  );
}

function HistoryExports() {
  return (
    <details className="group max-w-sm">
      <summary className={cn(buttonClasses({ variant: "ghost", size: "sm" }), "min-h-11 cursor-pointer list-none [&::-webkit-details-marker]:hidden")}>
        <Download aria-hidden="true" className="size-4" />
        Export household history
        <ChevronDown aria-hidden="true" className="size-3.5 group-open:rotate-180" />
      </summary>
      <div className="mt-1 rounded-md border border-line bg-surface px-3 py-2">
        <p className="text-sm text-ink-2">Both downloads cover all dates and targets across the household.</p>
        <div className="mt-1 flex flex-wrap gap-x-3">
          <a download href="/api/exports/maintenance?format=json" className={cn(buttonClasses({ variant: "ghost", size: "sm" }), "min-h-11")}>
            Full maintenance record (JSON)
          </a>
          <a download href="/api/exports/maintenance?format=csv&dataset=completions" className={cn(buttonClasses({ variant: "ghost", size: "sm" }), "min-h-11")}>
            All completions (CSV)
          </a>
        </div>
      </div>
    </details>
  );
}
