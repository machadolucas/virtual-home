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
import { Camera, Trash2, Upload } from "lucide-react";
import { Button, IconButton, Panel, toast } from "@/ui";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { linkTaskPhoto, unlinkTaskPhoto } from "@/server/actions/maintenance/attachments";
import { messageFor, useAction } from "./useAction";

export interface TaskPhotoView {
  linkId: string;
  attachmentId: string;
  caption: string | null;
  originalFilename: string;
  width: number | null;
  height: number | null;
  scope: "occurrence" | "completion";
}

export interface PhotoUploaderProps {
  accountId: string;
  occurrenceId: string;
  /** Where new photos attach: the open task, or the completion that closed it. */
  scope: "occurrence" | "completion";
  entityId: string;
  photos: readonly TaskPhotoView[];
  /** Closed tasks keep their photos but stop accepting new ones. */
  readOnly?: boolean;
}

const ACCEPT = "image/jpeg,image/png,image/webp";
const ACCOUNT_CHANGED = "The signed-in account changed. Sign back into the original account to retry, or discard this photo draft.";
type PhotoDraft =
  | { stage: "upload"; file: File }
  | { stage: "link"; attachmentId: string; name: string };

export function PhotoUploader({
  accountId,
  occurrenceId,
  scope,
  entityId,
  photos,
  readOnly = false,
}: PhotoUploaderProps) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const draftScope = useRef<HTMLSpanElement>(null);
  const attempt = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<PhotoDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const unlink = useAction(unlinkTaskPhoto, { success: "Photo detached. The file itself is kept." });

  useEffect(() => {
    const owner = draftScope.current;
    return () => {
      attempt.current?.abort();
      if (owner) clearEditorDirty(owner);
    };
  }, []);

  function clearDraft() {
    setDraft(null);
    setError(null);
    if (draftScope.current) clearEditorDirty(draftScope.current);
  }

  async function retry(photo: PhotoDraft): Promise<void> {
    if (attempt.current || readOnly) return;
    const controller = new AbortController();
    attempt.current = controller;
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
        current = { stage: "link", attachmentId: payload.id, name: current.file.name };
        setDraft(current);
      }
      const result = await linkTaskPhoto({
        attachmentId: current.attachmentId,
        scope,
        entityId,
        occurrenceId,
        role: null,
        expectedAccountId: accountId,
      });
      if (controller.signal.aborted) return;
      if (!result.ok) {
        setError(result.error === "photo_account_changed" ? ACCOUNT_CHANGED : messageFor(result));
        return;
      }
      clearDraft();
      toast({ title: "Photo attached.", tone: "success" });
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
    <Panel
      title="Photos"
      subtitle={
        readOnly
          ? "Attached while the work was being done."
          : "Before and after shots, a nameplate, a receipt. Location data is stripped when the file is stored."
      }
      actions={
        readOnly ? null : (
          <Button
            variant="secondary"
            size="sm"
            disabled={draft !== null || busy}
            icon={<Camera aria-hidden="true" />}
            onClick={() => inputRef.current?.click()}
          >
            Add a photo
          </Button>
        )
      }
    >
      <span ref={draftScope} data-unsaved hidden />
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        capture="environment"
        className="sr-only"
        aria-label="Take or choose a photo"
        disabled={readOnly || draft !== null || busy}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file || draft !== null || attempt.current || readOnly) return;
          const next = { stage: "upload" as const, file };
          if (draftScope.current) markEditorDirty(draftScope.current);
          setDraft(next);
          void retry(next);
        }}
      />

      {draft && !readOnly && (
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
                  {draft.stage === "upload" ? "Retry upload" : "Retry attaching photo"}
                </Button>
                <Button size="sm" variant="ghost" onClick={clearDraft}>Discard photo draft</Button>
              </div>
            </>
          )}
        </div>
      )}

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
                <Image
                  src={`/api/attachments/${photo.attachmentId}`}
                  alt={photo.caption ?? photo.originalFilename}
                  width={photo.width ?? 480}
                  height={photo.height ?? 360}
                  unoptimized
                  className="aspect-4/3 h-auto w-full object-cover"
                />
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
                    onClick={() => void unlink.run({ linkId: photo.linkId, occurrenceId })}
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
