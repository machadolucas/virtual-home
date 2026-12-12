"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AssetUploader } from "@/features/assets/AssetUploader";
import type { HouseDocumentType } from "@/domain/houseDocuments";
import type { LibraryCategory } from "./libraryCategory";
import { HouseDocumentUpload } from "./HouseDocumentUpload";
import { ServiceRecordCreator } from "./ServiceRecordCreator";
type DocumentTarget = { id: string; name: string; detail?: string; statusLabel?: string; assetId?: string | null };
export type DocumentTargets = Record<"equipment" | "projects" | "providers" | "bookings" | "completions", DocumentTarget[]>;
export function LibraryControls({ category, accountId, drawing }: { category: LibraryCategory; accountId: string; drawing?: HouseDocumentType }) {
  const router = useRouter();
  const [uploading, setUploading] = useState(false);
  if (category === "service") return <ServiceRecordCreator />;
  if (category === "house") return <HouseDocumentUpload accountId={accountId} drawing={drawing} />;
  const manualsOnly = category === "manuals";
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
    <div className="contents">
      {manualsOnly ? upload : <ServiceRecordCreator disabled={uploading}>{upload}</ServiceRecordCreator>}
    </div>
  );
}
