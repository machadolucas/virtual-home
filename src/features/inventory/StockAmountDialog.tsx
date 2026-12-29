"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ClipboardList, Minus } from "lucide-react";
import type { PartTrackingMode, PartUnit } from "@/db/schema";
import { Button, Dialog, Field, Input, Select, Textarea } from "@/ui";
import { formatQuantity, isWholeUnit, parseQuantityToMilli } from "@/features/inventory/units";
import { useAction } from "@/features/settings/actionClient";
import { stockTake, recordUse } from "@/server/actions/inventory/stock";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { countingChanged, shoppingAccountChanged } from "@/features/inventory/shoppingRequest";

interface StockAmountProps {
  accountId: string;
  partId: string;
  partName: string;
  unit: PartUnit;
  isKit: boolean;
  trackingMode: PartTrackingMode;
  shelfMilli: number;
  lots: readonly { value: string; label: string; hint?: string; balanceMilli: number }[];
  mode: "count" | "use";
  fromEquipmentId?: string;
}

const equipmentChanged = "This equipment or its supply has changed. Refresh and check the item before counting.";

export function StockAmountDialog(current: StockAmountProps) {
  const [opened, setOpened] = useState<typeof current | null>(null);
  const props = opened ?? current;
  const counting = props.mode === "count";
  const title = counting ? "Count stock" : "Record use";
  const initialAmount = !counting && props.trackingMode === "discrete" ? "1" : "";
  const router = useRouter();
  const active = useRecordActivity();
  const amountInput = useRef<HTMLInputElement>(null);
  const draftScope = useRef<HTMLSpanElement>(null);
  const [hasDraft, setHasDraft] = useState(false);
  const [open, setOpen] = useState(false);
  const [reviewedBalance, setReviewedBalance] = useState(props.shelfMilli);
  const [changedBalance, setChangedBalance] = useState<number | null>(null);
  const [amount, setAmount] = useState(initialAmount);
  const [notes, setNotes] = useState("");
  const [lot, setLot] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const countDrafts = useRef(new Map<string, { amount: string; notes: string; balance: number; changed: number | null }>());
  useEffect(() => {
    const scope = draftScope.current;
    return () => { if (scope) clearEditorDirty(scope); };
  }, []);

  function keepDraft() {
    setHasDraft(true);
    if (draftScope.current) markEditorDirty(draftScope.current);
  }
  function discard() {
    if (draftScope.current) clearEditorDirty(draftScope.current);
    setHasDraft(false);
    setOpened(null);
    setOpen(false);
  }
  const quantity = (milli: number) => formatQuantity(milli, props.unit, props.isKit);
  async function submit(input: { qtyMilli: number; key: string }) {
    const movement = {
      partId: props.partId, lotId: lot || null, notes,
      expectedAccountId: props.accountId,
      expectedQuantity: { unit: props.unit, trackingMode: props.trackingMode },
    };
    if (!counting) {
      return recordUse({ ...movement, qtyMilli: input.qtyMilli, requestId: input.key });
    }
    const result = await stockTake({
      ...movement,
      equipmentSource: props.fromEquipmentId ? { assetId: props.fromEquipmentId, partName: props.partName } : undefined,
      countedMilli: input.qtyMilli,
      expectedBalanceMilli: reviewedBalance,
      idempotencyKey: input.key,
    });
    // Use the balance checked inside the server's write transaction. Refreshing a parked
    // record cannot replace the props underneath a protected draft.
    if (!result.ok && result.error === "stock_count_balance_changed") {
      const current = (result.details as { currentBalanceMilli?: number } | undefined)?.currentBalanceMilli;
      if (typeof current === "number" && Number.isSafeInteger(current)) setChangedBalance(current);
    }
    return result;
  }
  const call = useAction<{ qtyMilli: number; key: string }, { deltaMilli: number }>(submit, {
    successTitle: counting ? "Stock count saved" : "Use recorded",
    showErrorToast: false,
    messages: {
      shopping_account_changed: shoppingAccountChanged,
      supply_counting_changed: countingChanged,
      equipment_supply_changed: equipmentChanged,
      stock_count_balance_changed: "Stock changed while you were counting. Check the shelf again before saving.",
      stock_use_request_changed: "Different use was already recorded with this request. Check the stock history.",
    },
    onSuccess: () => {
      discard();
      router.refresh();
    },
  });
  const qtyMilli = parseQuantityToMilli(amount);
  let error: string | undefined;
  if (amount.trim() && qtyMilli === null) {
    error = "Enter an amount with up to three decimal places.";
  } else if (qtyMilli !== null) {
    if (qtyMilli < 0 || (!counting && qtyMilli === 0)) error = counting ? "Enter zero or more." : "Enter more than zero.";
    else if (props.trackingMode === "discrete" && !isWholeUnit(qtyMilli)) error = "Enter a whole number.";
  }
  const stale = call.error === countingChanged || call.error === equipmentChanged;
  const frozen = call.pending || call.unconfirmed || stale;
  const selectedLot = props.lots.find(option => option.value === lot);
  function selectCountScope(value: string) {
    const next = value === "__all" ? "" : value;
    if (next === lot) return;
    // A total typed for the entire shelf must never become a count of one lot.
    countDrafts.current.set(lot, { amount, notes, balance: reviewedBalance, changed: changedBalance });
    const draft = countDrafts.current.get(next);
    const nextBalance = next ? props.lots.find(option => option.value === next)?.balanceMilli ?? 0 : props.shelfMilli;
    keepDraft();
    call.reset();
    setLot(next);
    setAmount(draft?.amount ?? "");
    setNotes(draft?.notes ?? "");
    setReviewedBalance(draft?.balance ?? nextBalance);
    setChangedBalance(draft?.changed ?? null);
  }
  const scopeName = counting && selectedLot ? `in ${selectedLot.label}` : "on the shelf";
  const remaining = reviewedBalance - (qtyMilli ?? 0);
  const lotRemaining = selectedLot ? selectedLot.balanceMilli - (qtyMilli ?? 0) : null;
  const shortage = !counting && (remaining < 0 || (lotRemaining !== null && lotRemaining < 0));
  let preview: string | null = null;
  if (qtyMilli !== null && !error && changedBalance === null) {
    if (counting) {
      preview = qtyMilli === reviewedBalance ? "Matches the recorded balance."
        : `${quantity(Math.abs(qtyMilli - reviewedBalance))} ${qtyMilli < reviewedBalance ? "less" : "more"} than recorded.`;
    } else {
      preview = selectedLot && lotRemaining !== null ? `${selectedLot.label} would have ${quantity(lotRemaining)} left. ` : "";
      preview += `The shelf balance would be ${quantity(remaining)}.`;
      if (shortage) preview += " This would leave negative stock. Record what you used, then check the shelf count.";
    }
  }
  return (
    <>
      <span ref={draftScope} data-unsaved hidden />
      <Dialog
        open={open && active}
        onOpenChange={next => {
          if (call.pending) return;
          if (next && !hasDraft) {
            countDrafts.current.clear();
            call.reset();
            setOpened(current);
            setReviewedBalance(current.shelfMilli);
            setChangedBalance(null);
            setAmount(!counting && current.trackingMode === "discrete" ? "1" : "");
            setNotes("");
            setLot("");
            setDetailsOpen(false);
          }
          setOpen(next);
        }}
        onOpenAutoFocus={event => {
          if (frozen || !amountInput.current) return;
          event.preventDefault();
          amountInput.current.focus();
          amountInput.current.select();
        }}
        trigger={<Button variant="secondary" size="sm" aria-label={current.fromEquipmentId ? `${title} for ${current.partName}` : undefined}
          icon={counting ? <ClipboardList aria-hidden="true" /> : <Minus aria-hidden="true" />}>{title}</Button>}
        title={title}
        description={`${props.partName} · ${quantity(reviewedBalance)} recorded ${scopeName}${changedBalance === null ? "" : " when you started counting"}.`}
        footer={<>
          <Button variant="ghost" onClick={call.unconfirmed || stale ? () => setOpen(false) : discard} disabled={call.pending}>
            {call.unconfirmed || stale ? "Close for now" : "Cancel"}
          </Button>
          {stale ? <Button onClick={() => { discard(); router.refresh(); }}>Discard and refresh</Button> :
          changedBalance !== null ? <Button variant="primary" onClick={() => {
            setReviewedBalance(changedBalance);
            setChangedBalance(null);
            call.reset();
            amountInput.current?.focus();
            amountInput.current?.select();
          }}>Review new balance</Button> : (
            <Button variant="primary" loading={call.pending} disabled={qtyMilli === null || Boolean(error)} onClick={() => {
              if (qtyMilli === null || error) return;
              keepDraft();
              call.run({ qtyMilli, key: call.idempotencyKey });
            }}>{call.unconfirmed ? "Confirm previous save" : counting ? "Save count" : "Save use"}</Button>
          )}
        </>}
      >
        <div className="space-y-4">
          {props.fromEquipmentId && <p className="text-sm text-ink-2">
            Stock is shared by all equipment. Count the spare supplies you have on hand.
          </p>}
          {counting && props.lots.length > 0 && (
            <Field label="Count scope" error={call.fieldErrors.lotId?.[0]}>{({ id, describedBy, invalid }) => (
              <Select id={id} describedBy={describedBy} invalid={invalid} disabled={frozen} value={lot || "__all"} onValueChange={selectCountScope}
                options={[
                  { value: "__all", label: "Whole shelf", hint: "All lots combined" },
                  ...props.lots.map(option => ({ value: option.value, label: option.label, hint: `${quantity(option.balanceMilli)} recorded` })),
                ]} />
            )}</Field>
          )}
          <Field label={counting ? (selectedLot ? "Quantity in this lot" : "Quantity on the shelf") : "Quantity used"} required error={error ?? call.fieldErrors[counting ? "countedMilli" : "qtyMilli"]?.[0]}>
            {({ id, describedBy, invalid, errorId }) => <Input id={id} ref={amountInput} inputMode="decimal" required
              aria-describedby={describedBy} aria-invalid={invalid || undefined} aria-errormessage={errorId} value={amount}
              disabled={frozen} onChange={event => { keepDraft(); setAmount(event.target.value); }}
              trailing={<span className="text-xs text-ink-3">{props.isKit ? "kits" : props.unit}</span>} />}
          </Field>
          {preview && <p role="status" className={`text-sm ${shortage ? "font-medium text-overdue" : "text-ink-2"}`}>{preview}</p>}
          <details open={detailsOpen || Boolean(call.fieldErrors.notes || call.fieldErrors.lotId)} onToggle={event => setDetailsOpen(event.currentTarget.open)}>
            <summary className="cursor-pointer py-2 text-sm text-ink-2">{!counting && props.lots.length ? "Lot or note" : "Add a note"}</summary>
            <div className="space-y-3 pb-2">
              {!counting && props.lots.length > 0 && <Field label="Lot" error={call.fieldErrors.lotId?.[0]}>{({ id, describedBy, invalid }) =>
                <Select id={id} describedBy={describedBy} invalid={invalid} disabled={frozen} value={lot || "__none"}
                  onValueChange={value => { keepDraft(); setLot(value === "__none" ? "" : value); }}
                  options={[{ value: "__none", label: "No particular lot" }, ...props.lots]} />}</Field>}
              <Field label="Note" error={call.fieldErrors.notes?.[0]}>{({ id, describedBy, invalid, errorId }) =>
                <Textarea id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} aria-errormessage={errorId}
                  rows={2} maxLength={500} value={notes} disabled={frozen} onChange={event => { keepDraft(); setNotes(event.target.value); }} />}</Field>
            </div>
          </details>
          {changedBalance !== null ? (
            <p role="alert" className="text-sm font-medium text-overdue">
              Stock changed while you were counting. {selectedLot ? `${selectedLot.label} now has ${quantity(changedBalance)} recorded.` : `New shelf balance: ${quantity(changedBalance)}.`} Check the shelf again before saving.
            </p>
          ) : call.error && <p role="alert" className="text-sm font-medium text-overdue">{call.error}</p>}
        </div>
      </Dialog>
    </>
  );
}
