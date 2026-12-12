"use client";
import { useState } from "react";
import type { HouseDocumentType } from "@/domain/houseDocuments";
import type { LibraryCategory } from "./libraryCategory";
import { LibraryUpload } from "./LibraryUpload";
import { ServiceRecordCreator } from "./ServiceRecordCreator";
type DocumentTarget = { id: string; name: string; detail?: string; statusLabel?: string; assetId?: string | null };
export type DocumentTargets = Record<"equipment" | "projects" | "providers" | "bookings" | "completions", DocumentTarget[]>;
export function LibraryControls({ category, accountId, drawing }: { category: LibraryCategory; accountId: string; drawing?: HouseDocumentType }) {
  const [uploading, setUploading] = useState(false);
  if (category === "service") return <ServiceRecordCreator />;
  const upload = <LibraryUpload key={accountId} category={category} accountId={accountId} drawing={drawing} onBusy={setUploading} />;
  return category === "all" ? <ServiceRecordCreator disabled={uploading}>{upload}</ServiceRecordCreator> : upload;
}
