"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AssetUploader } from "@/features/assets/AssetUploader";
import { ServiceRecordCreator } from "./ServiceRecordCreator";
type DocumentTarget = { id: string; name: string; detail?: string };
export type DocumentTargets = Record<"equipment" | "projects" | "providers" | "bookings" | "completions", DocumentTarget[]>;
export function LibraryControls({ manualsOnly }: { manualsOnly: boolean }) {
  const router = useRouter();
  const [uploading, setUploading] = useState(false);
  const upload = (
    <AssetUploader
        accept="application/pdf,image/*"
        kind={manualsOnly ? "manual" : undefined}
        label={manualsOnly ? "Upload manual" : "Upload document"}
        inputLabel={manualsOnly ? "Choose manual" : "Choose document"}
        onUploadStateChange={setUploading}
        onUploaded={(file) => {
          router.push(`/documents/${file.id}`);
          router.refresh();
        }}
    />
  );
  return (
    <div className="flex flex-wrap gap-2">
      {manualsOnly ? upload : <ServiceRecordCreator disabled={uploading}>{upload}</ServiceRecordCreator>}
    </div>
  );
}
