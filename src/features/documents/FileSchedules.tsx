"use client";
import { useEffect, useState } from "react";
import { recordHasUnsavedEdits } from "@/features/forms/unsaved";
import { SourceScheduleLinks } from "@/features/maintenance/SourceScheduleLinks";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { readFileSchedules } from "@/server/actions/documents";
import type { readSourceSchedules } from "@/server/queries/maintenance/sourceSchedules";
import { Button } from "@/ui";

type Schedules = ReturnType<typeof readSourceSchedules>;

export function FileSchedules({ initial, fileId, accountId, recordId }: {
  initial: Schedules; fileId: string; accountId: string; recordId: string;
}) {
  const active = useRecordActivity();
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{ baseline: Schedules; rows: Schedules; error?: string } | null>(null);
  useEffect(() => {
    // A parked metadata editor retains its original server children even when its source is revalidated.
    if (!active || !recordHasUnsavedEdits(`/documents/${recordId}`)) return;
    let current = true;
    void readFileSchedules({ fileId, expectedAccountId: accountId }).then(result => {
      if (!current) return;
      if (result.ok) setResponse({ baseline: initial, rows: result.data });
      else setResponse({ baseline: initial, rows: [], error: result.error === "unauthorized" || result.error === "filing_account_changed"
        ? "Sign back into the account that opened this file to see its schedules." : "Could not load schedules for this file." });
    }).catch(() => {
      if (current) setResponse({ baseline: initial, rows: [], error: "Could not load schedules for this file." });
    });
    return () => { current = false; };
  }, [active, initial, accountId, fileId, recordId, attempt]);

  const latest = response?.baseline === initial ? response : null;
  const rows = latest?.rows ?? initial;
  if (!rows.length && !latest?.error) return null;
  return <section aria-label="Schedules using this file">
    <h2 className="font-medium">Schedules using this file</h2>
    {latest?.error ? <div className="flex flex-wrap items-center gap-2">
      <span role="alert">{latest.error}</span>
      <Button size="sm" onClick={() => setAttempt(n => n + 1)}>Retry schedules</Button>
    </div> : <SourceScheduleLinks schedules={rows} />}
  </section>;
}
