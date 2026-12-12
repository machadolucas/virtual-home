"use client";

import { useRouter } from "next/navigation";
import { BookOpen } from "lucide-react";
import { useState } from "react";
import { AssetUploader } from "./AssetUploader";

export function EquipmentManualUpload({ assetId, accountId }: { assetId: string; accountId: string }) {
  const router = useRouter();
  const [saved, setSaved] = useState(false);
  // Refresh replaces this shortcut with the actual manual in Quick access.
  // Keep the confirmation here so it never covers the next document's controls.
  if (saved) return <p role="status" className="text-sm text-ink-2">Manual saved with this equipment</p>;
  return <AssetUploader kind="manual" accept="application/pdf,image/*" icon={<BookOpen aria-hidden="true" />}
    label="Add manual" inputLabel="Choose a manual for this equipment"
    equipment={{ assetId, role: "manual", accountId }}
    onUploaded={() => { setSaved(true); router.refresh(); }} />;
}
