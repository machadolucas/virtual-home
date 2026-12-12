"use client";
import { useRef, useState } from "react";
import Image from "next/image";
import { Button, Checkbox } from "@/ui";
import { DocumentLink } from "@/features/documents/DocumentViewer";
import { setChecklistProgress } from "@/server/actions/maintenance/progress";
import { TaskPhotoUpload } from "./PhotoUploader";
import { changedCheckPhoto, taskThumbnail, useTaskPhotos, type CheckProgress } from "./TaskPhotoCatalog";
import { useTaskReadings } from "./TaskReadings";
import { messageFor } from "./useAction";

export function ChecklistPhoto({ item, stepId, progress, onSaved, readOnly }: {
  item: { id: string; text: string }; stepId: string | null; progress?: CheckProgress;
  onSaved: (row: CheckProgress) => void; readOnly: boolean;
}) {
  const { photos, occurrenceId, accountId, added } = useTaskPhotos();
  const candidates = [...new Map(photos.filter(row => row.scope === "occurrence" && row.mime.startsWith("image/"))
    .map(row => [row.attachmentId, row])).values()];
  const photo = candidates.find(row => row.attachmentId === progress?.attachmentId);
  const check = { checklistItemId: item.id, stepId, expectedPhotoRevision: progress?.changedAtMs ?? null };
  const done = progress?.state === "done";
  const [error, setError] = useState("");
  const picker = useRef<HTMLDetailsElement>(null);
  const [token] = useState(() => Symbol());
  const readings = useTaskReadings();

  async function save(change: { state: "todo" | "done"; attachmentId?: string | null }) {
    if (readOnly || !readings.acquire(token)) return;
    setError("");
    try {
      const result = await setChecklistProgress({ occurrenceId, expectedAccountId: accountId, ...check, ...change });
      if (!result.ok) {
        if (result.error === "checklist_photo_changed") {
          const latest = changedCheckPhoto(result.details, check);
          if (latest) {
            if (latest.photo) added(latest.photo);
            onSaved(latest.row);
          }
        }
        setError(messageFor(result));
        return;
      }
      onSaved(result.data);
      if (picker.current?.open) {
        picker.current.open = false;
        picker.current.querySelector("summary")?.focus();
      }
    } catch {
      setError("The change was not confirmed. Try the same choice again.");
    } finally { readings.release(token); }
  }

  return <li data-procedure-check={item.id} tabIndex={-1}
    className="space-y-2 rounded-md border border-line bg-surface px-3 py-2" aria-label={item.text}>
    <Checkbox label={item.text} checked={done} disabled={readOnly || readings.owner !== null || (!done && !photo)}
      onCheckedChange={value => void save({ state: value === true ? "done" : "todo" })} />
    {photo ? <DocumentLink document={{ id: photo.attachmentId }} className="inline-flex min-h-11 items-center gap-2 text-sm text-accent-text underline">
      <Image src={taskThumbnail(photo)} alt="" width={48} height={36} unoptimized className="h-9 w-12 rounded object-cover" />
      {photo.caption || photo.originalFilename}
    </DocumentLink> : <p className="text-sm text-ink-2">{progress?.attachmentId ? "The recorded photo is unavailable on this task."
      : done ? "Checked · No photo was recorded for this check." : readOnly ? "No photo recorded." : "Choose or add a photo to check this item."}</p>}
    {!readOnly && <div className="flex flex-wrap items-start gap-2">
      {candidates.some(row => row.attachmentId !== photo?.attachmentId) && <details ref={picker}>
        <summary className="cursor-pointer rounded px-2 py-3 text-sm text-accent-text md:py-2">{photo ? "Choose a different task photo" : "Choose a task photo"}</summary>
        <ul className="max-h-64 overflow-auto">
          {candidates.filter(row => row.attachmentId !== photo?.attachmentId).map(row => <li key={row.attachmentId}>
            <button type="button" disabled={readings.owner !== null} onClick={() => void save({ attachmentId: row.attachmentId, state: "done" })}
              className="flex min-h-11 w-full items-center gap-2 rounded px-2 text-left text-sm hover:bg-surface-2 focus-visible:outline">
              <Image src={taskThumbnail(row)} alt="" width={48} height={36} unoptimized className="h-9 w-12 rounded object-cover" />
              Use {row.caption || row.originalFilename}
            </button>
          </li>)}
        </ul>
      </details>}
      <TaskPhotoUpload accountId={accountId} occurrenceId={occurrenceId} scope="occurrence" entityId={occurrenceId}
        check={check} label={item.text} onProgress={row => { setError(""); onSaved(row); }} />
      {progress?.attachmentId && <Button size="sm" variant="ghost" disabled={readings.owner !== null}
        onClick={() => void save({ attachmentId: null, state: "todo" })}>Clear photo from check</Button>}
    </div>}
    {error && <p role="alert" className="text-sm text-overdue">{error}</p>}
  </li>;
}
