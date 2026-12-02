"use client";
import { useEffect, useRef } from "react";
import type { EquipmentDraft } from "@/server/actions/assets/schemas";
import { createEquipmentDraft } from "@/server/actions/assets/equipment";
import type { ActionResult } from "@/server/api/action";
import { Button, buttonClasses } from "@/ui";

export type EquipmentDraftFile = { role: "manual" | "nameplate"; file: File };
export type EquipmentSubmission = { equipment: EquipmentDraft; attachment: EquipmentDraftFile | null };

export async function submitNewEquipment({ equipment, attachment }: EquipmentSubmission): Promise<ActionResult<{ assetId: string }>> {
  if (!attachment) return createEquipmentDraft(equipment);
  const body = new FormData();
  body.set("file", attachment.file);
  body.set("newEquipment", JSON.stringify({ ...equipment, fileRole: attachment.role }));
  const response = await fetch("/api/upload", {
    method: "POST", headers: { "x-vh-equipment-account": equipment.expectedAccountId }, body,
  });
  const result = await response.json();
  if (response.ok && typeof result?.assetId === "string" && typeof result.linkId === "string") {
    return { ok: true, data: { assetId: result.assetId } };
  }
  if (response.ok || response.status >= 500 || response.status === 408) throw new Error("Unconfirmed equipment save");
  return { ok: false, error: typeof result?.details?.message === "string" && response.status === 415 ? result.details.message : result?.error ?? "equipment_save_failed", details: result?.details };
}

export function EquipmentDraftAttachment({ value, showError, onChange }: { value: EquipmentDraftFile | null; showError: boolean; onChange: (choice: EquipmentDraftFile | null) => void }) {
  const disclosure = useRef<HTMLDetailsElement>(null);
  useEffect(() => { if (showError && disclosure.current) disclosure.current.open = true; }, [showError]);
  return <details ref={disclosure} className="rounded-lg border border-line">
    <summary className="cursor-pointer rounded-lg px-4 py-3 font-medium focus-visible:outline-2 focus-visible:outline-offset-2">
      Manual or nameplate (optional)
      {value && <span className="mt-1 block break-words text-xs font-normal text-ink-2">
        {value.role === "manual" ? "Manual" : "Nameplate photo"} · {value.file.name}
      </span>}
    </summary>
    <div className="flex flex-wrap items-center gap-2 px-4 pb-4">
      {(["manual", "nameplate"] as const).map(role => <label key={role} className={`${buttonClasses({ variant: "secondary" })} cursor-pointer focus-within:outline-2 focus-within:outline-offset-2`}>
        {role === "manual" ? "Choose manual" : "Choose nameplate photo"}
        <input type="file" className="sr-only" accept={role === "manual" ? "application/pdf,image/*" : "image/*"}
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            if (file) onChange({ role, file });
            event.currentTarget.value = "";
          }} />
      </label>)}
      {value && <Button type="button" variant="ghost" onClick={() => onChange(null)}>Remove selected file</Button>}
      <p className="w-full text-xs text-ink-2">The file is uploaded when you add the equipment.</p>
    </div>
  </details>;
}
