"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { Pencil } from "lucide-react";
import { Button, Dialog } from "@/ui";
import { formatMilli } from "@/features/inventory/units";
import { useAction } from "@/features/settings/actionClient";
import { setConsumables } from "@/server/actions/assets/equipment";
import {
  ConsumableRows, consumableMessages, readConsumableRows,
  type ConsumableOption, type ConsumableRowDraft, type SavedConsumable,
} from "../ConsumableRows";

type Fit = { fitId: string; partId: string; partName: string; unitName: string };
type Snapshot = {
  accountId: string;
  assetId: string;
  initial: readonly SavedConsumable[];
  fromFit?: Fit;
};

type Submission = {
  fromFit?: Fit;
  accountId: string;
  assetId: string;
  expectedConsumables: Pick<SavedConsumable, "partId" | "role" | "qtyMilli" | "notes">[];
  consumables: NonNullable<ReturnType<typeof readConsumableRows>["values"]>;
};

const conflict = "The saved supplies changed while you were editing. Load the saved list to replace your draft with those changes.";

export function ConsumablesEditor({
  assetId, accountId, initial, partOptions, fromFit,
}: Snapshot & { partOptions: readonly ConsumableOption[] }) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  // A refresh while editing must not advance the version we compare against on save.
  const [draft, setDraft] = useState<(Snapshot & { rows: ConsumableRowDraft[] }) | null>(null);
  const submitted = useRef<Submission | null>(null);
  const call = useAction(setConsumables, {
    successTitle: "Consumables saved",
    showErrorToast: false,
    messages: {
      ...consumableMessages,
      equipment_consumables_changed: conflict,
      equipment_fit_changed: "The equipment or fit record changed. Close this form and reopen the supply before saving.",
      equipment_account_changed: "Sign back into the account that opened this editor before saving.",
    },
    onError: message => {
      if (message === conflict || Object.values(consumableMessages).includes(message)) {
        startRefresh(() => router.refresh());
      }
    },
    onSuccess: () => {
      setDraft(null);
      router.refresh();
    },
  });
  const stale = call.error === conflict;
  const locked = call.pending || call.unconfirmed;
  const reading = readConsumableRows(draft?.rows ?? [], partOptions, draft?.initial);

  const open = () => {
    call.reset();
    submitted.current = null;
    const suggested = fromFit && partOptions.find(part => part.value === fromFit.partId);
    const addLine = suggested && !initial.some(row => row.partId === suggested.value) && initial.length < 30;
    setDraft({
      assetId, accountId, initial, fromFit,
      rows: [
        ...(addLine ? [{ partId: suggested.value, role: "" as const, qty: "1", expectedUnit: suggested.unit }] : []),
        ...initial.map(({ partId, role, qtyMilli, notes, unit }) => ({
          partId, role, qty: formatMilli(qtyMilli), notes: notes ?? "", expectedUnit: unit,
        })),
      ],
    });
  };

  const save = () => {
    if (!draft || call.pending || stale) return;
    if (call.unconfirmed) {
      // The first save may have committed. Retry exactly that payload, even after a refresh.
      if (submitted.current) call.run(submitted.current);
      return;
    }
    if (!reading.values) return;
    submitted.current = {
      fromFit: draft.fromFit,
      accountId: draft.accountId,
      assetId: draft.assetId,
      expectedConsumables: draft.initial.map(({ partId, role, qtyMilli, notes }) => ({ partId, role, qtyMilli, notes })),
      consumables: reading.values,
    };
    call.run(submitted.current);
  };

  const close = () => {
    if (call.pending) return;
    if (call.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?")) return;
    setDraft(null);
    if (call.unconfirmed) router.refresh();
  };

  return <Dialog
    open={draft !== null}
    onOpenChange={next => {
      if (next) open();
      else close();
    }}
    hideClose={locked}
    size="lg"
    trigger={<Button size="sm" className="min-h-11 md:min-h-8" icon={<Pencil aria-hidden="true" />}>
      {fromFit ? <>{initial.some(row => row.partId === fromFit.partId) ? "Edit amounts" : "Set amount"}
        <span className="sr-only"> for {fromFit.unitName}</span></> : "Edit consumables"}
    </Button>}
    title="What this unit consumes"
    description={draft?.fromFit ? `Edit supplies for ${draft.fromFit.unitName}. Check the role and amount needed for one change.`
      : "Save the amounts needed for one change. You can reuse them when adding supplies to work on this unit."}
    footer={<>
      {call.error && <p role="alert" className="w-full text-sm font-medium text-overdue">{call.error}</p>}
      <Button variant="ghost" onClick={close} disabled={call.pending}>{call.unconfirmed ? "Close" : "Cancel"}</Button>
      {stale ? <Button loading={refreshing} disabled={locked} onClick={open}>Load saved list</Button> :
        <Button variant="primary" loading={call.pending} disabled={!call.unconfirmed && !reading.values} onClick={save}>
          {call.unconfirmed ? "Confirm save" : "Save"}
        </Button>}
    </>}
  >
    {draft && <ConsumableRows rows={draft.rows} parts={partOptions} reading={reading}
      disabled={locked || stale} onChange={rows => {
        if (call.error) call.reset();
        setDraft({ ...draft, rows });
      }} />}
  </Dialog>;
}
