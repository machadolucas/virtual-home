"use client";

import { CalendarClock } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { SourceScheduleLinks } from "@/features/maintenance/SourceScheduleLinks";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { readManualMaintenance } from "@/server/actions/documents";
import type { ManualIndex } from "@/server/documents/manualIndex";
import { Button } from "@/ui";
import { useFileSchedules } from "./FileRecords";
import { ReminderReview } from "./FileScheduleAction";

type Props = { accountId: string; fileId: string; goToPage: (page: number) => void };

export function ManualMaintenance({ accountId, fileId, goToPage }: Props) {
  const active = useRecordActivity();
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const panel = useRef<HTMLDetailsElement>(null);
  function showSource(page: number) {
    if (panel.current) {
      panel.current.open = false;
      panel.current.querySelector("summary")?.focus({ preventScroll: true });
      panel.current.scrollIntoView({ block: "nearest" });
    }
    goToPage(page);
  }
  return <details ref={panel} onToggle={event => setOpen(event.currentTarget.open)}
    className="rounded-lg border border-line bg-surface px-3 text-sm open:pb-3">
    <summary className="cursor-pointer py-3 font-medium text-accent-text">
      <CalendarClock className="mr-1 inline size-4" aria-hidden="true" />
      Maintenance in this manual
    </summary>
    {open && active && <Suggestions key={attempt} accountId={accountId} fileId={fileId}
      goToPage={showSource} retry={() => setAttempt(n => n + 1)} />}
  </details>;
}

function Suggestions({ accountId, fileId, goToPage, retry }: Props & { retry: () => void }) {
  const [result, setResult] = useState<ManualIndex | "account" | "error" | null>(null);
  const schedules = useFileSchedules();
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read(remaining: number) {
      try {
        const reply = await readManualMaintenance({ expectedAccountId: accountId, fileId });
        if (!active) return;
        if (!reply.ok) {
          setResult(reply.error === "unauthorized" || reply.error === "filing_account_changed" ? "account" : "error");
        } else if (reply.data.status === "pending" && remaining) {
          timer = setTimeout(() => void read(remaining - 1), 2500);
        } else setResult(reply.data);
      } catch {
        if (active) setResult("error");
      }
    }
    void read(2);
    return () => { active = false; clearTimeout(timer); };
  }, [accountId, fileId]);

  if (!result) return <p role="status">Looking for maintenance intervals in the indexed pages…</p>;
  if (result === "account" || result === "error" || result.status === "pending") {
    return <div className="flex flex-wrap items-center gap-2">
      <p role="status">{result === "account" ? "Sign back into the account that opened this manual."
        : result === "error" ? "Could not check the manual."
          : "The manual is still being indexed. You can already review the open page."}</p>
      <Button onClick={retry}>Check again</Button>
    </div>;
  }
  if (!("suggestions" in result)) return <p role="status">{result.status === "scan"
    ? "This is a scan. Use Read text on a maintenance page to check it for reminders."
    : result.status === "unavailable" ? "This manual is no longer available."
      : "This PDF could not be indexed. Check the original file for maintenance intervals."}</p>;

  const citedPages = new Set(result.suggestions.flatMap(item => [...item.pages, item.conflictingPage]));
  const related = schedules.filter(plan => plan.page != null && citedPages.has(plan.page));
  return <div className="space-y-2">
    <p role="status" className="text-sm text-ink-2">
      {result.suggestions.length ? "Check the original wording before saving. Review opens an editable schedule."
        : "No clear repeat instructions found. You can still schedule work from any page."}
      {result.status === "truncated" && " Only part of this manual could be checked or shown."}
    </p>
    {related.length > 0 && <div className="rounded-md bg-surface-2 px-2 py-1">
      <p className="font-medium">Existing schedules citing these pages</p>
      <SourceScheduleLinks schedules={related} />
    </div>}
    <ul className="max-h-80 divide-y divide-line overflow-y-auto">
      {result.suggestions.map(({ pages, reminder, conflictingPage }) => <li key={reminder.text} className="py-1">
        <div className="flex flex-wrap items-center gap-1">
          {(conflictingPage && !pages.includes(conflictingPage) ? [...pages, conflictingPage] : pages).map(page => (
            <Button key={page} variant="ghost" size="sm" className="h-11 text-accent-text md:h-8" onClick={() => goToPage(page)}>Page {page}</Button>
          ))}
        </div>
        {conflictingPage ? <p className="px-2 py-1"><strong>{reminder.text}</strong> · Different intervals listed. Check the original wording before choosing one.</p>
          : <ReminderReview source={{ accountId, fileId, page: pages[0]! }} reminder={reminder} />}
      </li>)}
    </ul>
  </div>;
}
