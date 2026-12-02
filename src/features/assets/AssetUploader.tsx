"use client";
/**
 * A file picker that stages a file at `/api/upload` and hands the resulting attachment back to
 * the caller.
 *
 * This is the part of `src/features/maintenance/PhotoUploader.tsx` that has nothing to do with
 * maintenance: posting the file, showing upload progress, and turning an upload failure into a
 * readable toast. What happens with the returned attachment id (which role, which entity, whether
 * a second server action runs) is the caller's business, so this component takes an `onUploaded`
 * callback instead of calling a server action itself — the equipment page needs two different
 * links (a close-up photo, a manual with a chosen role) from the same upload mechanics.
 */
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import type { AssetDocumentRole } from "./labels";
import { Button } from "@/ui";
import { toast } from "@/ui";

import { uploadAsset, type UploadedFile } from "./uploadAsset";
export type { UploadedFile } from "./uploadAsset";

type FileHandler = { onUploaded: (file: UploadedFile) => Promise<void> | void; onFilesSelected?: never }
  | { onFilesSelected: (files: File[]) => Promise<void>; onUploaded?: never };

export type AssetUploaderProps = FileHandler & {
  /** e.g. `"image/jpeg,image/png,image/webp"` or `"application/pdf,image/*"`. */
  accept: string;
  /** Opens the rear camera directly on a phone. Only sensible when `accept` is image-only. */
  capture?: boolean;
  /** Forwarded to `/api/upload`'s `kind` field. Omit to let the server sniff it. */
  kind?: "photo" | "pdf" | "manual" | "video" | "other";
  equipment?: { assetId: string; role: AssetDocumentRole; accountId: string };
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  /** Accessible name for the hidden input, read by screen readers before the button's own label. */
  inputLabel: string;
  onUploadStateChange?: (uploading: boolean) => void;
};

/** `POST /api/upload`, then `onUploaded` — see `src/app/api/upload/route.ts` for the response shape. */
export function AssetUploader({
  accept,
  capture = false,
  kind,
  onFilesSelected,
  equipment,
  label,
  icon,
  disabled = false,
  inputLabel,
  onUploadStateChange,
  onUploaded,
}: AssetUploaderProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const processingSelection = useRef(false);
  const openedPicker = useRef<typeof onFilesSelected>(undefined);
  useEffect(() => {
    const input = inputRef.current;
    const clearSelection = () => { openedPicker.current = undefined; };
    input?.addEventListener("cancel", clearSelection);
    return () => input?.removeEventListener("cancel", clearSelection);
  }, []);
  const [uploading, setUploading] = useState(false);
  const [unfiled, setUnfiled] = useState<UploadedFile | null>(null);
  const unconfirmedHint = equipment ? "Reopen this equipment to check its files. Choosing the same file again will keep a single link for this file type."
    : "Check the document library for the file before uploading it again.";

  async function upload(file: File): Promise<void> {
    setUploading(true);
    onUploadStateChange?.(true);
    try {
      const result = await uploadAsset(file, { kind, equipment });
      if (!result.ok) {
        toast({
          title: result.unconfirmed ? "Could not confirm the upload" : "The file was not stored",
          description: result.unconfirmed ? unconfirmedHint : result.message,
          tone: "error", duration: 0,
        });
        return;
      }
      if (result.equipmentMissing) {
        setUnfiled(result.file);
        return;
      }
      setUnfiled(null);
      await onUploaded?.(result.file);
    } catch {
      toast({
        title: "Could not confirm the upload",
        description: unconfirmedHint,
        tone: "error",
        duration: 0,
      });
    } finally {
      setUploading(false);
      onUploadStateChange?.(false);
    }
  }

  async function selectFiles(files: File[]) {
    const first = files[0];
    if (!first || disabled || processingSelection.current) return;
    processingSelection.current = true;
    try {
      // The visible upload action owns the destination even if its filter changes while the native picker is open.
      const handler = openedPicker.current ?? onFilesSelected;
      openedPicker.current = undefined;
      if (handler) await handler(files);
      else await upload(first);
    } finally {
      processingSelection.current = false;
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={Boolean(onFilesSelected)}
        capture={capture ? "environment" : undefined}
        className="sr-only"
        tabIndex={-1}
        aria-label={inputLabel}
        disabled={disabled || uploading}
        onChange={(event) => {
          void selectFiles(Array.from(event.currentTarget.files ?? []));
        }}
      />
      <Button
        type="button"
        variant="secondary"
        size="sm"
        loading={uploading}
        disabled={disabled}
        icon={icon}
        onClick={() => { openedPicker.current = onFilesSelected; inputRef.current?.click(); }}
      >
        {label}
      </Button>
      {unfiled && <p role="status" className="w-full break-words text-sm text-ink-2">
        The file is saved in Documents. Its link to this equipment could not be confirmed.{" "}
        <Link href={`/documents/${unfiled.id}`} className="text-accent-text underline">Open {unfiled.originalFilename}</Link>
      </p>}
    </>
  );
}
