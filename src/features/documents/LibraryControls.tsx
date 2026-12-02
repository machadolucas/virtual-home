"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AssetUploader } from "@/features/assets/AssetUploader";
import type { LibraryCategory } from "./libraryCategory";
import { ServiceRecordCreator } from "./ServiceRecordCreator";
type DocumentTarget = { id: string; name: string; detail?: string };
export type DocumentTargets = Record<"equipment" | "projects" | "providers" | "bookings" | "completions", DocumentTarget[]>;
export function LibraryControls({ category }: { category: LibraryCategory }) {
  const router = useRouter();
  const [uploading, setUploading] = useState(false);
  if (category === "service") return <ServiceRecordCreator />;
  const manualsOnly = category === "manuals";
  const house = category === "house";
  const upload = (
    <AssetUploader
        accept="application/pdf,image/*"
        kind={manualsOnly ? "manual" : undefined}
        filing={house ? "house" : undefined}
        label={house ? "Upload house document" : manualsOnly ? "Upload manual" : "Upload document"}
        inputLabel={house ? "Choose house document" : manualsOnly ? "Choose manual" : "Choose document"}
        onUploadStateChange={setUploading}
        onUploaded={(file) => {
          router.push(`/documents/${file.id}`);
          router.refresh();
        }}
    />
  );
  return (
    <div className="contents">
      {manualsOnly || house ? upload : <ServiceRecordCreator disabled={uploading}>{upload}</ServiceRecordCreator>}
    </div>
  );
}
