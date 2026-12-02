"use client";

import { useRouter } from "next/navigation";
import { BookOpen } from "lucide-react";
import { toast } from "@/ui";
import { AssetUploader } from "./AssetUploader";

export function EquipmentManualUpload({ assetId, accountId }: { assetId: string; accountId: string }) {
  const router = useRouter();
  return <AssetUploader kind="manual" accept="application/pdf,image/*" icon={<BookOpen aria-hidden="true" />}
    label="Add manual" inputLabel="Choose a manual for this equipment"
    equipment={{ assetId, role: "manual", accountId }}
    onUploaded={() => { toast({ title: "Manual saved with this equipment", tone: "success" }); router.refresh(); }} />;
}
