"use client";

import { DocumentLink } from "@/features/documents/DocumentViewer";
/**
 * Adding a photo to a task, from a phone standing in front of the equipment.
 *
 * The bytes go to `/api/upload`, which is the only place a file enters the data directory: it
 * sniffs the real type, strips GPS, dedupes by hash and returns an attachment id. This component
 * then calls one server action to record the link. `capture="environment"` opens the rear camera
 * directly on iOS and Android instead of the photo library.
 */
import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { Camera, FileText, Trash2, Upload } from "lucide-react";
import { Button, IconButton, Panel } from "@/ui";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { linkTaskPhoto, unlinkTaskPhoto } from "@/server/actions/maintenance/attachments";
import { changedCheckPhoto, taskThumbnail, useTaskPhotos, type PhotoCheck, type CheckProgress } from "./TaskPhotoCatalog";
import { useTaskReadings } from "./TaskReadings";
import { messageFor, useAction } from "./useAction";

export interface PhotoUploaderProps {
  accountId: string;
  occurrenceId: string;
  /** Where new photos attach: the open task, or the completion that closed it. */
  scope: "occurrence" | "completion";
  entityId: string;
  /** Closed tasks keep their photos but stop accepting new ones. */
  readOnly?: boolean;
}

const ACCEPT = "image/jpeg,image/png,image/webp";
const ACCOUNT_CHANGED = "The signed-in account changed. Sign back into the original account to retry, or discard this photo draft.";
type PhotoDraft = ({ stage: "upload"; file: File } | { stage: "link"; attachmentId: string; name: string; replacing?: boolean }) & { check?: PhotoCheck };

export function TaskPhotoUpload({ accountId, occurrenceId, scope, entityId, check, label, onProgress }: PhotoUploaderProps & {
  check?: PhotoCheck; label?: string; onProgress?: (row: CheckProgress) => void;
}) {
  const catalog = useTaskPhotos();
  const { acquire, release, owner: readingOwner } = useTaskReadings();
  const [token] = useState(() => Symbol());
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const draftScope = useRef<HTMLSpanElement>(null);
  const attempt = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [draft, setDraft] = useState<PhotoDraft | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const owner = draftScope.current;
    return () => {
      attempt.current?.abort();
      release(token);
      if (owner) clearEditorDirty(owner);
    };
  }, [release, token]);

  function clearDraft() {
    release(token);
    setDraft(null);
    setError(null);
    if (draftScope.current) clearEditorDirty(draftScope.current);
  }

  async function retry(photo: PhotoDraft): Promise<void> {
    if (attempt.current || (photo.check && !acquire(token, true))) return;
    const controller = new AbortController();
    attempt.current = controller;
    setConfirmation("");
    setBusy(true);
    setError(null);
    let current = photo;
    try {
      if (current.stage === "upload") {
        const body = new FormData();
        body.set("file", current.file);
        body.set("kind", "photo");
        const response = await fetch("/api/upload", {
          method: "POST",
          headers: { "x-vh-photo-account": accountId },
          body,
          signal: controller.signal,
        });
        const payload: unknown = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!response.ok) {
          setError(readUploadMessage(payload) ?? `The photo upload was not confirmed (${response.status}).`);
          return;
        }
        if (!payload || typeof payload !== "object" || !("id" in payload) || typeof payload.id !== "string") {
          setError("The upload returned no confirmation. Retry with the same photo.");
          return;
        }
        current = { stage: "link", attachmentId: payload.id, name: current.file.name, check: current.check };
        setDraft(current);
      }
      const result = await linkTaskPhoto({
        attachmentId: current.attachmentId,
        scope,
        entityId,
        occurrenceId,
        role: null,
        expectedAccountId: accountId,
        check: current.check,
      });
      if (controller.signal.aborted) return;
      if (!result.ok) {
        if (result.error === "checklist_photo_changed" && current.check) {
          const latest = changedCheckPhoto(result.details, current.check);
          if (latest) {
            if (latest.photo) catalog.added(latest.photo);
            onProgress?.(latest.row);
            setDraft({ ...current, replacing: true, check: { ...current.check, expectedPhotoRevision: latest.row.changedAtMs } });
          }
        }
        setError(result.error === "photo_account_changed" ? ACCOUNT_CHANGED : messageFor(result));
        return;
      }
      catalog.added(result.data.photo);
      if (result.data.progress) onProgress?.(result.data.progress);
      clearDraft();
      setConfirmation(label ? `Photo saved for ${label}.` : `${current.name} attached to this task.`);
      router.refresh();
    } catch {
      if (!controller.signal.aborted) {
        setError(current.stage === "upload"
          ? "The connection dropped before the upload was confirmed. Retry with the same photo."
          : "The connection dropped before the attachment was confirmed. Retry attaching the uploaded photo.");
      }
    } finally {
      attempt.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <div>
      <Button variant="secondary" size="sm" disabled={draft !== null || busy || Boolean(check && readingOwner)}
        icon={<Camera aria-hidden="true" />} onClick={() => inputRef.current?.click()}>
        {label ? `Add photo for ${label}` : "Add a photo"}
      </Button>
      <span role="status" className="sr-only">{confirmation}</span>
      <span ref={draftScope} data-unsaved hidden />
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        capture="environment"
        className="sr-only"
        aria-label={label ? `Take or choose a photo for ${label}` : "Take or choose a photo"}
        disabled={draft !== null || busy || Boolean(check && readingOwner)}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file || draft !== null || attempt.current) return;
          const next = { stage: "upload" as const, file, check };
          if (draftScope.current) markEditorDirty(draftScope.current);
          setDraft(next);
          void retry(next);
        }}
      />

      {draft && (
        <div className="mb-3 rounded-md border border-line p-3 text-sm">
          <p className="break-all font-medium">{draft.stage === "upload" ? draft.file.name : draft.name}</p>
          {busy ? (
            <p role="status">{draft.stage === "upload" ? "Uploading photo…" : "Attaching photo…"}</p>
          ) : (
            <>
              {error && <p role="alert" className="text-overdue">{error}</p>}
              {draft.stage === "link" && <p className="text-ink-2">The uploaded photo is in Documents.</p>}
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" onClick={() => void retry(draft)}>
                  {draft.stage === "upload" ? "Retry upload" : draft.replacing ? "Use the uploaded photo instead" : "Retry attaching photo"}
                </Button>
                <Button size="sm" variant="ghost" onClick={clearDraft}>Discard photo draft</Button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function PhotoUploader(props: PhotoUploaderProps) {
  const { readOnly, occurrenceId } = props;
  const { photos, removed } = useTaskPhotos();
  const unlink = useAction(unlinkTaskPhoto, { success: "Photo detached. The file itself is kept.", inlineErrors: true });
  const usedBy = unlink.failure?.details as { message?: string } | undefined;
  return (
    <Panel title="Photos" subtitle={readOnly ? "Attached while the work was being done."
      : "Before and after shots, a nameplate, a receipt. Location data is stripped when the file is stored."}
      actions={readOnly ? undefined : <TaskPhotoUpload {...props} />}>
      {unlink.failure && <p role="alert" className="mb-2 text-sm text-overdue">{unlink.failure.error === "photo_used_by_check" && usedBy?.message ? usedBy.message : messageFor(unlink.failure)}</p>}
      {photos.length === 0 ? (
        <p className="text-sm text-ink-3">
          {readOnly
            ? "No photos were attached to this task."
            : "No photos yet. On a phone this opens the camera directly."}
        </p>
      ) : (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {photos.map((photo) => (
            <li key={photo.linkId} className="group relative">
              <DocumentLink document={{id:photo.attachmentId}}
                className="block overflow-hidden rounded-md border border-line bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {photo.mime.startsWith("image/") ? <Image
                  src={taskThumbnail(photo)}
                  alt={photo.caption ?? photo.originalFilename}
                  width={photo.width ?? 480}
                  height={photo.height ?? 360}
                  unoptimized
                  className="aspect-4/3 h-auto w-full object-cover"
                /> : <span className="flex aspect-4/3 items-center justify-center">
                  <FileText aria-hidden="true" /><span className="sr-only">{photo.caption || photo.originalFilename}</span>
                </span>}
              </DocumentLink>
              <p className="mt-1 truncate text-xs text-ink-3">
                {photo.caption ?? photo.originalFilename}
              </p>
              {readOnly ? null : (
                <div className="absolute right-1.5 top-1.5">
                  <IconButton
                    label={`Detach ${photo.caption ?? photo.originalFilename}`}
                    size="sm"
                    variant="secondary"
                    loading={unlink.pending}
                    icon={<Trash2 aria-hidden="true" />}
                    onClick={async () => { if (await unlink.run({ linkId: photo.linkId, occurrenceId })) removed(photo.linkId); }}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {readOnly ? null : (
        <p className="mt-3 flex items-center gap-1.5 text-xs text-ink-3">
          <Upload aria-hidden="true" className="size-3.5" />
          JPEG, PNG or WebP. Files are served only to signed-in members, never from a public folder.
        </p>
      )}
    </Panel>
  );
}

function readUploadMessage(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const details = (payload as { details?: unknown }).details;
  if (typeof details === "object" && details !== null) {
    const message = (details as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  const error = (payload as { error?: unknown }).error;
  return error === "photo_account_changed" ? ACCOUNT_CHANGED : typeof error === "string" ? error : null;
}
