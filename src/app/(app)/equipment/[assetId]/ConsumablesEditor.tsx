"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { Pencil } from "lucide-react";
import { Button, Dialog } from "@/ui";
import { formatMilli } from "@/features/inventory/units";
import { PlanSupplyCreator, type WorkSupply } from "@/features/maintenance/PlanSupplyCreator";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { useAction } from "@/features/settings/actionClient";
import { setConsumables } from "@/server/actions/assets/equipment";
import {
  CONSUMABLE_LIMIT, ConsumableRows, consumableMessages, readConsumableRows,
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
  const active = useRecordActivity();
  const [creator, setCreator] = useState<"closed" | "open" | "unconfirmed">("closed");
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const [refreshing, startRefresh] = useTransition();
  // A refresh while editing must not advance the version we compare against on save.
  const [draft, setDraft] = useState<(Snapshot & { rows: ConsumableRowDraft[] }) | null>(null);
  // Use creation receipts only until the server supplies a fresh catalog. A newer
  // catalog can rename, archive or change the unit of a recently added supply.
  const [recent, setRecent] = useState<{
    catalog: readonly ConsumableOption[];
    parts: ConsumableOption[];
  } | null>(null);
  const parts = recent?.catalog === partOptions ? recent.parts : partOptions;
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
  const reading = readConsumableRows(draft?.rows ?? [], parts, draft?.initial);
  const emptyIndex = draft?.rows.findLastIndex(row => !row.partId) ?? -1;

  function addSupply(supply: WorkSupply, qtyMilli: number) {
    if (!draft || locked || stale) return;
    if (call.error) call.reset();
    if (!parts.some(option => option.value === supply.value)) {
      setRecent({ catalog: partOptions, parts: [...parts, {
        ...supply, trackingMode: supply.unit === "pcs" ? "discrete" : "measured", isKit: false,
      }] });
    }
    // A lost response can leave the new item selectable before confirmation.
    // Reuse an unfinished row and keep any deliberate notes and role.
    if (!draft.rows.some(row => row.partId === supply.value)) {
      const line = { partId: supply.value, qty: formatMilli(qtyMilli), expectedUnit: supply.unit };
      if (emptyIndex >= 0) {
        setDraft({ ...draft, rows: draft.rows.map((row, i) => i === emptyIndex ? { ...row, ...line } : row) });
      } else if (draft.rows.length < CONSUMABLE_LIMIT) {
        setDraft({ ...draft, rows: [...draft.rows, { ...line, role: "" }] });
      }
    }
    router.refresh();
  }

  const open = () => {
    call.reset();
    setCreator("closed");
    submitted.current = null;
    const suggested = fromFit && partOptions.find(part => part.value === fromFit.partId);
    const addLine = suggested && !initial.some(row => row.partId === suggested.value) && initial.length < CONSUMABLE_LIMIT;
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
    if (!draft || call.pending || stale || creator !== "closed") return;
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
    if (call.pending || creator === "open") return;
    const uncertain = call.unconfirmed || creator === "unconfirmed";
    if (uncertain && !window.confirm("The save may have succeeded. Close without confirming it?")) return;
    setDraft(null);
    if (uncertain) router.refresh();
  };

  return <><Dialog
    open={active && draft !== null}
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
      {creator === "unconfirmed" && <p role="status" className="w-full text-sm text-ink-2">
        Review the unconfirmed supply before saving these amounts.
      </p>}
      <Button variant="ghost" onClick={close} disabled={call.pending}>{call.unconfirmed ? "Close" : "Cancel"}</Button>
      {stale ? <Button loading={refreshing} disabled={locked} onClick={open}>Load saved list</Button> :
        <Button variant="primary" loading={call.pending} disabled={creator !== "closed" || (!call.unconfirmed && !reading.values)} onClick={save}>
          {call.unconfirmed ? "Confirm save" : "Save"}
        </Button>}
    </>}
  >
    {draft && <ConsumableRows rows={draft.rows} parts={parts} reading={reading}
      newSupply={<Button size="sm" variant="ghost" className="min-h-11 md:min-h-8"
        ref={setTrigger} aria-haspopup="dialog" onClick={() => setCreator("open")}
        disabled={locked || stale || (emptyIndex < 0 && draft.rows.length >= CONSUMABLE_LIMIT)}>
        {creator === "unconfirmed" ? "Review unconfirmed supply" : "New supply"}
      </Button>}
      disabled={locked || stale || creator === "unconfirmed"} onChange={rows => {
        if (call.error) call.reset();
        setDraft({ ...draft, rows });
      }} />}
  </Dialog>
  {/* The outer dialog unmounts while its record is parked. Keep the creator and
      its pending receipt beside it, and wait for its trigger before reopening. */}
  {draft && <PlanSupplyCreator accountId={draft.accountId} visible={active && creator === "open"}
    onAdded={addSupply} equipment={{
      trigger, initialQuantity: draft.rows[emptyIndex]?.qty,
      onClose: needsConfirmation => setCreator(needsConfirmation ? "unconfirmed" : "closed"),
    }} />}
  </>;
}
