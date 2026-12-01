"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/ui";
import { AssetUploader } from "@/features/assets/AssetUploader";
import { ServiceDocumentForm } from "./ServiceDocumentForm";
export type DocumentTargets = { equipment: {id:string;name:string}[]; projects: {id:string;name:string}[]; providers: {id:string;name:string}[]; bookings: {id:string;name:string}[]; completions: {id:string;name:string}[] };
export function LibraryControls({ serviceTargets }: { serviceTargets: DocumentTargets | null }) {
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const manualsOnly = serviceTargets === null;

  return (
    <div className="flex flex-wrap gap-2">
      <AssetUploader
        accept="application/pdf,image/*"
        kind={manualsOnly ? "manual" : undefined}
        label={manualsOnly ? "Upload manual" : "Upload document"}
        inputLabel={manualsOnly ? "Choose manual" : "Choose document"}
        onUploaded={(file) => {
          router.push(`/documents/${file.id}`);
          router.refresh();
        }}
      />
      {serviceTargets && (
        <Button data-discard-editor={creating || undefined} onClick={() => setCreating(value => !value)}>
          {creating ? "Cancel service record" : "New service record"}
        </Button>
      )}
      {creating && serviceTargets && <div className="w-full"><ServiceDocumentForm targets={serviceTargets} /></div>}
    </div>
  );
}
