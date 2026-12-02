"use client";
import { createContext, useContext, useState, type ReactNode } from "react";
import type { ProgressRow, TaskPhoto } from "@/server/queries/maintenance/task";

export type PhotoView = Pick<TaskPhoto, "linkId" | "attachmentId" | "scope" | "originalFilename" | "caption" | "width" | "height" | "mime" | "hasWebCopy">;
export function taskThumbnail(photo: PhotoView) {
  return `/api/attachments/${encodeURIComponent(photo.attachmentId)}${photo.hasWebCopy ? "?v=thumb" : ""}`;
}

export type CheckProgress = Omit<ProgressRow, "changedBy">;
export interface PhotoCheck { stepId: string | null; checklistItemId: string; expectedPhotoRevision: number | null }
type Overlay = { added: PhotoView[]; removed: string[] };

const Catalog = createContext<{
  accountId: string; occurrenceId: string; photos: PhotoView[];
  added: (photo: PhotoView) => void; removed: (linkId: string) => void;
} | null>(null);

export function TaskPhotoCatalog({ accountId, occurrenceId, photos, children }: {
  accountId: string; occurrenceId: string; photos: PhotoView[]; children: ReactNode;
}) {
  const [overlay, setOverlay] = useState<Overlay>({ added: [], removed: [] });
  const [previous, setPrevious] = useState(photos);
  if (previous !== photos) {
    setPrevious(photos);
    const ids = new Set(photos.map(row => row.linkId));
    setOverlay({ added: overlay.added.filter(row => !ids.has(row.linkId)), removed: overlay.removed.filter(id => ids.has(id)) });
  }
  const visible = new Map(photos.map(row => [row.linkId, row]));
  for (const row of overlay.added) visible.set(row.linkId, row);
  for (const id of overlay.removed) visible.delete(id);
  return <Catalog.Provider value={{ accountId, occurrenceId, photos: [...visible.values()],
    added: photo => setOverlay(old => ({ ...old, added: [...old.added.filter(row => row.linkId !== photo.linkId), photo] })),
    removed: linkId => setOverlay(old => ({ added: old.added.filter(row => row.linkId !== linkId), removed: [...old.removed, linkId] })),
  }}>{children}</Catalog.Provider>;
}

export function useTaskPhotos() {
  const value = useContext(Catalog);
  if (!value) throw new Error("Missing task photo catalog");
  return value;
}

/** A stale editor receives the actual committed row so the member can review it before a replacement. */
export function changedCheckPhoto(details: unknown, check: Pick<PhotoCheck, "stepId" | "checklistItemId">) {
  const snapshot = details as { progress?: CheckProgress; photo?: PhotoView } | undefined;
  const row = snapshot?.progress;
  if (row?.itemKind !== "checklist" || row.checklistItemId !== check.checklistItemId || row.stepId !== check.stepId) return null;
  const photo = snapshot?.photo;
  return { row, photo: photo?.scope === "occurrence" && row.attachmentId === photo.attachmentId ? photo : null };
}
