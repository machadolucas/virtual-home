"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { PartUnit } from "@/db/schema/inventory";
import { formatQuantity, isWholeUnit, parseQuantityToMilli } from "@/features/inventory/units";
import { createSupplyForWork } from "@/server/actions/inventory/parts";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { Button, Dialog, Field, Input } from "@/ui";
import { newRequestKey } from "./useAction";

export type WorkSupply = { value: string; label: string; unit: PartUnit; hint?: string };
type Submission = { name: string; unit: PartUnit; qtyMilli: number; expectedAccountId: string; requestId: string };
const units: Record<PartUnit, string> = {
  pcs: "Pieces", l: "Litres (l)", ml: "Millilitres (ml)", m: "Metres (m)", kg: "Kilograms (kg)", g: "Grams (g)",
};

export function PlanSupplyCreator({ accountId, visible, onAdded, equipment }: {
  accountId: string; visible: boolean;
  onAdded: (supply: WorkSupply, qtyMilli: number) => void;
  equipment?: {
    initialQuantity?: string;
    trigger: HTMLButtonElement | null;
    onClose: (needsConfirmation: boolean) => void;
  };
}) {
  const [planOpen, setPlanOpen] = useState(false);
  const open = visible && (equipment ? !!equipment.trigger : planOpen);
  const [name, setName] = useState("");
  const [unit, setUnit] = useState<PartUnit>("pcs");
  const [editedQuantity, setQuantity] = useState<string | null>(null);
  const quantity = editedQuantity ?? (equipment?.initialQuantity || "1");
  const [pending, setPending] = useState(false);
  const [terminal, setTerminal] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<Submission | null>(null);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  // The dialog is portaled. Keep its draft with the editor that opened it.
  const draftScope = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const scope = draftScope.current;
    return () => { if (scope) clearEditorDirty(scope); };
  }, []);
  const nameInput = useRef<HTMLInputElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!pending && open) {
      if (terminal) backButton.current?.focus();
      else if (unconfirmed) confirmButton.current?.focus();
    }
  }, [terminal, unconfirmed, pending, open]);
  const qtyMilli = parseQuantityToMilli(quantity);
  const amountError = qtyMilli === null || qtyMilli <= 0 ? "Enter a positive quantity with up to three decimal places."
    : unit === "pcs" && !isWholeUnit(qtyMilli) ? "Enter a whole number of pieces." : "";

  function reset() {
    if (draftScope.current) clearEditorDirty(draftScope.current);
    setName(""); setUnit("pcs"); setQuantity(null); setError(""); setUnconfirmed(null); setTerminal(false);
  }

  function changeOpen(next: boolean) {
    if (inFlight.current) return;
    if (!next && !unconfirmed) reset();
    if (!equipment) setPlanOpen(next);
    else if (!next) equipment.onClose(!!unconfirmed);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (inFlight.current || terminal || !name.trim() || qtyMilli === null || amountError) return;
    const draft = unconfirmed ?? { name: name.trim(), unit, qtyMilli, expectedAccountId: accountId, requestId: newRequestKey() };
    // Keep an inherited amount frozen through an interrupted request and a return to the editor.
    setQuantity(quantity);
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      const result = await createSupplyForWork({
        name: draft.name, unit: draft.unit, expectedAccountId: draft.expectedAccountId, requestId: draft.requestId,
      });
      if (result.ok) {
        const { partId, name: savedName, unit: savedUnit } = result.data;
        onAdded({ value: partId, label: savedName, unit: savedUnit, hint: savedUnit }, draft.qtyMilli);
        reset();
        if (equipment) equipment.onClose(false);
        else setPlanOpen(false);
      } else if (result.error === "internal") {
        setUnconfirmed(draft);
        setError("The save could not be confirmed. Confirm the original supply before adding it to the draft.");
      } else if (result.error === "unauthorized" || result.error === "plan_supply_account_changed") {
        setError("Sign back into the account that opened this editor to save the supply.");
      } else if (result.error === "plan_supply_changed" || result.error === "plan_supply_request_conflict" || result.error === "not_found") {
        setTerminal(true);
        setUnconfirmed(null);
        setError("This supply was already saved with different details or is no longer available. Go back to choose or enter a supply.");
      } else {
        setError("The supply could not be saved. Check its name and unit and try again.");
      }
    } catch {
      setUnconfirmed(draft);
      setError("The connection was interrupted. Confirm the original supply before adding it to the draft.");
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return <>
    <span ref={draftScope} data-unsaved hidden />
    <Dialog open={open} onOpenChange={changeOpen} size="sm" hideClose={pending}
      returnFocusRef={equipment && { current: equipment.trigger }}
      trigger={!equipment && <Button size="sm" variant="ghost">
        {unconfirmed ? "Review unconfirmed supply" : "New supply"}
      </Button>}
      title={equipment ? "New supply for this unit" : "New supply for this work"}
      description={equipment
        ? "Saving adds this item to Supplies even if you cancel the equipment edit. Stock stays unchanged."
        : "The supply stays in Supplies even if you cancel this work. Saving it leaves stock unchanged."}
      onOpenAutoFocus={event => {
        event.preventDefault();
        (unconfirmed ? confirmButton.current : nameInput.current)?.focus();
      }}>
      <form className="space-y-4" onChange={() => { if (draftScope.current) markEditorDirty(draftScope.current); }} onSubmit={submit}>
        <fieldset disabled={terminal || pending || Boolean(unconfirmed)} className="min-w-0 space-y-3">
          <Field label="Supply name" required>{({ id }) =>
            <Input ref={nameInput} id={id} value={name} onChange={event => setName(event.target.value)} maxLength={200} required />}</Field>
          <Field label="Unit">{({ id }) =>
            <select id={id} value={unit} onChange={event => setUnit(event.target.value as PartUnit)}
              className="min-h-11 w-full rounded-md border border-line bg-surface px-3 text-ink">
              {Object.entries(units).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>}</Field>
          <Field label={equipment ? "Amount per change" : "Expected quantity for this work"} error={amountError}>{({ id, describedBy, invalid, errorId }) =>
            <Input id={id} inputMode="decimal" value={quantity} onChange={event => setQuantity(event.target.value)}
              aria-invalid={invalid} aria-describedby={describedBy} aria-errormessage={errorId} />}</Field>
        </fieldset>
        {error && <p role="alert" className="text-sm text-overdue">{error}</p>}
        <div className="flex flex-wrap gap-2">
          {!terminal && <Button type="submit" ref={confirmButton} variant="primary" loading={pending} disabled={!name.trim() || Boolean(amountError)}>
            {unconfirmed ? "Confirm saved supply" : equipment ? "Save supply and add" : "Save supply and add to work"}
          </Button>}
          <Button ref={backButton} disabled={pending} variant="ghost" onClick={() => changeOpen(false)}>
            {unconfirmed || terminal ? equipment ? "Back to equipment" : "Back to work" : "Cancel"}
          </Button>
        </div>
        {unconfirmed && <p className="text-sm text-ink-2">Confirm to add {formatQuantity(unconfirmed.qtyMilli, unconfirmed.unit)} to the draft.</p>}
      </form>
    </Dialog>
  </>;
}
