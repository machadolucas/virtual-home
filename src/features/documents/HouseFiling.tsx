"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { HOUSE_DOCUMENT_LABELS, HOUSE_DOCUMENT_TYPES, type HouseDocumentType } from "@/domain/houseDocuments";
import { fileHouseDocument } from "@/server/actions/documents";
import { useAction } from "@/features/settings/actionClient";
import { Field, Select } from "@/ui";

type Filing = { type: HouseDocumentType | null; updatedAtMs: number };

export function HouseFiling({ fileId, accountId, type, updatedAtMs }: Filing & { fileId: string; accountId: string }) {
  const router = useRouter();
  const [observed, setObserved] = useState<Filing | null>(null);
  const shown = observed && observed.updatedAtMs > updatedAtMs ? observed.type : type;
  const save = useAction(async (next: HouseDocumentType | null) => {
    const result = await fileHouseDocument({ id: fileId, expectedType: shown, type: next, expectedAccountId: accountId });
    if (!result.ok && result.error === "house_filing_changed") {
      const current = result.details;
      if (current && typeof current === "object" && "type" in current && "updatedAtMs" in current &&
          typeof current.updatedAtMs === "number") {
        const savedType = current.type === null ? null : HOUSE_DOCUMENT_TYPES.find(kind => kind === current.type);
        if (savedType !== undefined) setObserved({ type: savedType, updatedAtMs: current.updatedAtMs });
      }
    }
    return result;
  }, {
    showErrorToast: false,
    messages: {
      house_filing_changed: "The filing changed elsewhere. Review the current type before choosing again.",
      filing_account_changed: "Sign back into the account that opened this document to change its filing.",
    },
    onSuccess: result => { setObserved(result); router.refresh(); },
  });
  return <div className="space-y-2">
    <Field label="House document type" className="max-w-sm">
      {({ id }) => <Select id={id} value={shown ?? ""} placeholder="File in House documents…" disabled={save.pending}
        options={[
          ...HOUSE_DOCUMENT_TYPES.map(value => ({ value, label: HOUSE_DOCUMENT_LABELS[value] })),
          ...(shown === null ? [] : [{ value: "unfile", label: "Remove from House documents", hint: "Keep the file in All documents." }]),
        ]}
        onValueChange={value => {
          const next = value === "unfile" ? null : HOUSE_DOCUMENT_TYPES.find(kind => kind === value);
          if (next !== undefined && next !== shown) save.run(next);
        }} />}
    </Field>
    {save.error && <p role="alert" className="text-sm text-overdue">{save.error}</p>}
  </div>;
}
