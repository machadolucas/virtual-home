"use client";
import Link from "next/link";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { recordHasUnsavedEdits } from "@/features/forms/unsaved";
import { SourceScheduleLinks } from "@/features/maintenance/SourceScheduleLinks";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { readFileRecords } from "@/server/actions/documents";
import type { serviceRecordsUsingFile } from "@/server/queries/documents";
import type { readSourceSchedules } from "@/server/queries/maintenance/sourceSchedules";
import type { currentInstructionsUsingFile } from "@/server/queries/maintenance/procedures";
import { Button } from "@/ui";
import { ServiceRecordCreator } from "./ServiceRecordCreator";

type FileLinks = {
  schedules: ReturnType<typeof readSourceSchedules>;
  instructions: ReturnType<typeof currentInstructionsUsingFile>;
  serviceRecords: ReturnType<typeof serviceRecordsUsingFile>;
};
const CurrentLinks = createContext<Pick<FileLinks, "schedules" | "instructions">>({ schedules: [], instructions: [] });

export function useFileSchedules() {
  return useContext(CurrentLinks).schedules;
}

export function FileSchedules() {
  const { schedules, instructions } = useContext(CurrentLinks);
  return <>
    {schedules.length > 0 && <section aria-label="Schedules using this file">
      <h2 className="font-medium">Schedules using this file</h2>
      <SourceScheduleLinks schedules={schedules} />
    </section>}
    {instructions.length > 0 && <section aria-label="Instructions using this file">
      <h2 className="font-medium">Instructions using this file</h2>
      <ul>{instructions.map(item => <li key={item.id}>
        <Link href={`/procedures/${item.id}`} scroll={false} className="inline-flex min-h-11 items-center text-accent-text underline">
          {item.title}
        </Link>
      </li>)}</ul>
    </section>}
  </>;
}

export function FileRecords({ initial, fileId, fileName, accountId, recordId, original, children }: {
  initial: FileLinks; fileId: string; fileName?: string; accountId: string; recordId: string; original: boolean; children: ReactNode;
}) {
  const active = useRecordActivity();
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{ baseline: FileLinks; rows?: FileLinks; error?: string } | null>(null);
  useEffect(() => {
    // A parked metadata editor retains its original server children even when its source is revalidated.
    if (!active || !recordHasUnsavedEdits(`/documents/${recordId}`)) return;
    let current = true;
    const unavailable = "Could not load the records using this file.";
    void readFileRecords({ fileId, expectedAccountId: accountId, includeServiceRecords: original }).then(result => {
      if (!current) return;
      if (result.ok) setResponse({ baseline: initial, rows: result.data });
      else setResponse({ baseline: initial, error: result.error === "unauthorized" || result.error === "filing_account_changed"
        ? "Sign back into the account that opened this file to see its linked records." : unavailable });
    }).catch(() => {
      if (current) setResponse({ baseline: initial, error: unavailable });
    });
    return () => { current = false; };
  }, [active, initial, accountId, fileId, recordId, original, attempt]);

  const latest = response?.baseline === initial ? response : null;
  const rows = latest ? latest.rows : initial;
  const paperwork = rows?.serviceRecords ?? [];
  return <CurrentLinks.Provider value={rows ?? { schedules: [], instructions: [] }}>
    {children}
    {latest?.error && <div className="mt-4 flex flex-wrap items-center gap-2">
      <span role="alert">{latest.error}</span>
      <Button size="sm" onClick={() => setAttempt(n => n + 1)}>Retry linked records</Button>
    </div>}
    {original && <div className="mt-4 space-y-2">
      {paperwork.length > 0 && <section aria-label="Service records using this file">
        <h2 className="font-medium">Service records using this file</h2>
        <ul>{paperwork.map(record => <li key={record.id}>
          <Link href={`/documents/${record.id}`} prefetch={false} scroll={false}
            className="flex min-h-11 flex-col justify-center py-1 text-accent-text hover:underline [overflow-wrap:anywhere]">
            <span>{record.name}</span>
            {record.info && <span className="line-clamp-2 text-xs text-ink-2">{record.info}</span>}
          </Link>
        </li>)}</ul>
      </section>}
      <ServiceRecordCreator attachmentId={fileId} attachmentName={fileName} disabled={Boolean(latest?.error)} hasServiceRecords={paperwork.length > 0} />
    </div>}
  </CurrentLinks.Provider>;
}
