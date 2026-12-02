"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { HOUSE_DOCUMENT_LABELS, HOUSE_DOCUMENT_TYPES, type HouseDocumentType } from "@/domain/houseDocuments";
import { fileHouseDocument } from "@/server/actions/documents";
import { useAction } from "@/features/settings/actionClient";
import { Button, Field, Select } from "@/ui";

export function HouseFiling({ fileId, type }: { fileId: string; type: HouseDocumentType | null }) {
  const router = useRouter();
  const [shown, setShown] = useState(type);
  const save = useAction(async (input: { id: string; expectedType: HouseDocumentType | null; type: HouseDocumentType | null }) => {
    const result = await fileHouseDocument(input);
    if (!result.ok && result.error === "house_filing_changed") {
      const current = result.details && typeof result.details === "object" && "type" in result.details ? result.details.type : undefined;
      if (current === null) setShown(null);
      else {
        const latest = HOUSE_DOCUMENT_TYPES.find(kind => kind === current);
        if (latest) setShown(latest);
      }
    }
    return result;
  }, {
    showErrorToast: false,
    messages: { house_filing_changed: "The filing changed elsewhere. Review the current type before choosing again." },
    onSuccess: result => { setShown(result.type); router.refresh(); },
  });
  const change = (next: HouseDocumentType | null) => save.run({ id: fileId, expectedType: shown, type: next });
  return <div className="space-y-2">
    {shown === null ? (
      <Button loading={save.pending} onClick={() => change("general")}>File in House documents</Button>
    ) : (
      <Field label="House document type" className="max-w-sm">
        {({ id }) => <Select id={id} value={shown} disabled={save.pending}
          options={[
            ...HOUSE_DOCUMENT_TYPES.map(value => ({ value, label: HOUSE_DOCUMENT_LABELS[value] })),
            { value: "unfile", label: "Remove from House documents", hint: "Keep the file in All documents." },
          ]}
          onValueChange={value => {
            if (value === "unfile") change(null);
            else {
              const next = HOUSE_DOCUMENT_TYPES.find(kind => kind === value);
              if (next) change(next);
            }
          }} />}
      </Field>
    )}
    {save.error && <p role="alert" className="text-sm text-overdue">{save.error}</p>}
  </div>;
}
