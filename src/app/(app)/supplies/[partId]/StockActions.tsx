"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  Boxes,
  ClipboardList,
  Minus,
  Gauge,
  Undo2,
} from "lucide-react";
import type { PartTrackingMode, PartUnit } from "@/db/schema";
import { Button, Dialog, Field, Input, Select, Textarea } from "@/ui";
import { KIT_RULE_TEXT } from "@/features/inventory/labels";
import { formatQuantity, isWholeUnit, parseQuantityToMilli } from "@/features/inventory/units";
import { useAction } from "@/features/settings/actionClient";
import {
  explodeKit,
  setEstimate,
  stockTake,
  recordUse,
  undoExplode,
} from "@/server/actions/inventory/stock";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { PurchaseDialog } from "../PurchaseDialog";

export interface StockActionsProps {
  accountId: string;
  request: { version: string; remainingMilli: number } | null;
  partId: string;
  partName: string;
  unit: PartUnit;
  isKit: boolean;
  trackingMode: PartTrackingMode;
  tracksLots: boolean;
  shelfMilli: number;
  defaultStoragePlaceId: string | null;
  componentCount: number;
  storagePlaces: readonly { value: string; label: string }[];
  lots: readonly { value: string; label: string; hint?: string; balanceMilli: number }[];
  /** Open lot with a known full size — the only lot an estimate can be set on. */
  estimateLot: { id: string; label: string; estimatePct: number | null; updatedAtMs: number } | null;
  undoableGroups: readonly { groupId: string; occurredAtMs: number; kitQtyMilli: number }[];
  today: string;
}

/** Used amounts subtract from current stock; counts explicitly reconcile the shelf total. */
export function StockActions(props: StockActionsProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <PurchaseDialog {...props} />
      <StockAmountDialog {...props} mode="use" />
      <StockAmountDialog {...props} mode="count" />
      {props.isKit ? <ExplodeDialog {...props} /> : null}
      {props.isKit && props.undoableGroups.length > 0 ? <UndoDialog {...props} /> : null}
      {props.trackingMode === "estimated" ? <EstimateDialog {...props} /> : null}
    </div>
  );
}

function StockAmountDialog(props: StockActionsProps & { mode: "count" | "use" }) {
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
    setOpen(false);
  }
  const quantity = (milli: number) => formatQuantity(milli, props.unit, props.isKit);
  async function submit(input: { qtyMilli: number; key: string }) {
    const movement = { partId: props.partId, lotId: lot || null, notes };
    if (!counting) {
      return recordUse({ ...movement, qtyMilli: input.qtyMilli, requestId: input.key });
    }
    const result = await stockTake({
      ...movement,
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
  const frozen = call.pending || call.unconfirmed;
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
            setReviewedBalance(props.shelfMilli);
            setChangedBalance(null);
            setAmount(initialAmount);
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
        trigger={<Button variant="secondary" size="sm" icon={counting ? <ClipboardList aria-hidden="true" /> : <Minus aria-hidden="true" />}>{title}</Button>}
        title={title}
        description={`${props.partName} · ${quantity(reviewedBalance)} recorded ${scopeName}${changedBalance === null ? "" : " when you started counting"}.`}
        footer={<>
          <Button variant="ghost" onClick={call.unconfirmed ? () => setOpen(false) : discard} disabled={call.pending}>
            {call.unconfirmed ? "Close for now" : "Cancel"}
          </Button>
          {changedBalance !== null ? <Button variant="primary" onClick={() => {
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

function ExplodeDialog(props: StockActionsProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState("1");

  const call = useAction(explodeKit, {
    successTitle: "Kit opened",
    successDescription: (data) => `Its ${data.componentPartIds.length} contents now carry the stock.`,
    onSuccess: () => {
      setOpen(false);
      router.refresh();
    },
  });

  const kitsAvailable = props.shelfMilli / 1000;
  // `parseInt(count, 10) || 1` turned "", "0" and "abc" into one box and wrote a real explode
  // group for it. A box count nobody typed is not a default, it is a guess about stock.
  const boxes = readBoxCount(count);

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button
          variant="secondary"
          size="sm"
          icon={<Boxes aria-hidden="true" />}
          disabled={props.componentCount === 0}
        >
          Open a kit
        </Button>
      }
      title="Open a kit"
      description={KIT_RULE_TEXT}
      footer={
        <>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={call.pending}>
            Cancel
          </Button>
          <Button
            loading={call.pending}
            disabled={boxes === null}
            onClick={() => {
              if (boxes === null) return;
              call.run({
                kitPartId: props.partId,
                count: boxes,
                idempotencyKey: call.idempotencyKey,
              });
            }}
          >
            Open it
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-sm leading-6 text-ink-2">
          One box leaves this item and its {props.componentCount} contents arrive on their own
          items, in a single movement you can undo. Nothing is counted twice, which is why
          &ldquo;how many filters do I have&rdquo; stays one number.
        </p>

        <Field
          label="How many boxes"
          required
          help={`${kitsAvailable} on hand. Opening more than you have is allowed and shows as a negative — but it usually means a stock take is overdue.`}
          error={
            count.trim() === "" || boxes !== null
              ? undefined
              : "A whole number of boxes, at least one."
          }
        >
          {({ id, describedBy, invalid, errorId }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              aria-errormessage={errorId}
              value={count}
              onChange={(event) => setCount(event.target.value)}
              inputMode="numeric"
              autoFocus
            />
          )}
        </Field>

        {call.error === null ? null : (
          <p role="alert" className="text-sm font-medium text-overdue">
            {call.error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

function UndoDialog(props: StockActionsProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const first = props.undoableGroups[0];
  const [groupId, setGroupId] = useState(first?.groupId ?? "");

  const call = useAction(undoExplode, {
    successTitle: "Kit re-sealed",
    successDescription: (data) => `${data.rowCount} movement(s) mirrored.`,
    onSuccess: () => {
      setOpen(false);
      router.refresh();
    },
  });

  const fieldError = (name: string): string | undefined => call.fieldErrors[name]?.[0];

  if (first === undefined) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button variant="ghost" size="sm" icon={<Undo2 aria-hidden="true" />}>
          Undo opening
        </Button>
      }
      title="Undo opening a kit"
      description="Writes the mirror image of that movement: the box comes back and its contents leave. The original rows stay in the ledger."
      footer={
        <>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={call.pending}>
            Cancel
          </Button>
          <Button
            loading={call.pending}
            onClick={() =>
              call.run({
                kitPartId: props.partId,
                groupId,
                idempotencyKey: call.idempotencyKey,
              })
            }
          >
            Undo it
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field
          label="Which opening"
          required
          error={fieldError("groupId")}
        >
          {({ id, describedBy, invalid }) => (
            <Select
              id={id}
              describedBy={describedBy}
              invalid={invalid}
              value={groupId}
              onValueChange={setGroupId}
              options={props.undoableGroups.map((group) => ({
                value: group.groupId,
                label: `${formatQuantity(-group.kitQtyMilli, props.unit, true)} on ${new Date(group.occurredAtMs).toISOString().slice(0, 10)}`,
                hint: `Group ${group.groupId.slice(0, 8)}`,
              }))}
            />
          )}
        </Field>
        <p className="text-sm text-ink-3">
          Only an opening that has not been undone appears here — a movement can be reversed once,
          and the database enforces that rather than trusting this list.
        </p>
        {call.error === null ? null : (
          <p role="alert" className="text-sm font-medium text-overdue">
            {call.error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

function EstimateDialog(props: StockActionsProps) {
  const router = useRouter();
  const lot = props.estimateLot;
  const [draft, setDraft] = useState<{ lot: NonNullable<StockActionsProps["estimateLot"]>; pct: number } | null>(null);
  const changedMessage = "The open lot changed. Close this dialog and reopen it to review the current estimate.";

  const call = useAction(setEstimate, {
    successTitle: "Estimate saved",
    showErrorToast: false,
    successDescription: (data) =>
      `${data.estimatePct ?? 0} % — the ledger now reads ${formatQuantity(data.remainingMilli, props.unit, false)}.`,
    messages: { estimate_lot_changed: changedMessage },
    onError: (message) => { if (message === changedMessage) router.refresh(); },
    onSuccess: () => {
      setDraft(null);
      router.refresh();
    },
  });
  const changed = draft !== null && (call.error === changedMessage || !lot || lot.id !== draft.lot.id ||
    lot.updatedAtMs !== draft.lot.updatedAtMs || lot.estimatePct !== draft.lot.estimatePct);

  if (lot === null && draft === null) {
    return (
      <Button variant="secondary" size="sm" icon={<Gauge aria-hidden="true" />} disabled>
        Set estimate
      </Button>
    );
  }

  return (
    <Dialog
      open={draft !== null}
      onOpenChange={(open) => {
        if (call.pending) return;
        if (!open) setDraft(null);
        else if (lot) {
          call.reset();
          setDraft({ lot, pct: lot.estimatePct ?? 50 });
        }
      }}
      trigger={
        <Button variant="secondary" size="sm" icon={<Gauge aria-hidden="true" />} disabled={!lot}>
          Set estimate
        </Button>
      }
      title="How much is left?"
      description="For something you cannot weigh: judge it by eye and the ledger records the implied change, so the two never drift apart."
      footer={
        <>
          <Button variant="ghost" onClick={() => setDraft(null)} disabled={call.pending}>
            Cancel
          </Button>
          <Button
            loading={call.pending}
            disabled={!draft || changed}
            onClick={() => {
              if (!draft || changed) return;
              call.run({
                partId: props.partId,
                lotId: draft.lot.id,
                estimatePct: draft.pct,
                expectedLot: { updatedAtMs: draft.lot.updatedAtMs, estimatePct: draft.lot.estimatePct },
              });
            }}
          >
            Save the estimate
          </Button>
        </>
      }
    >
      {draft && <div className="flex flex-col gap-4">
        <p className="text-sm text-ink-2">
          Lot <strong className="font-semibold text-ink">{draft.lot.label}</strong>
        </p>

        {/* A native range input: it is the one control where the platform's keyboard support
            (arrows, Home/End, Page Up/Down) is already exactly right. */}
        <div className="flex flex-col gap-2">
          <label htmlFor="estimate-range" className="text-[0.8125rem] font-medium text-ink-2">
            Remaining
          </label>
          <div className="flex items-center gap-3">
            <input
              id="estimate-range"
              type="range"
              min={0}
              max={100}
              step={1}
              value={draft.pct}
              disabled={changed || call.pending}
              onChange={(event) => setDraft({ ...draft, pct: event.target.valueAsNumber })}
              className="h-11 flex-1 accent-accent"
              aria-describedby="estimate-value"
            />
            <output
              id="estimate-value"
              className="vh-tnum w-14 text-right text-sm font-semibold text-ink"
            >
              {draft.pct} %
            </output>
          </div>
        </div>

        {!changed && call.error === null ? null : (
          <p role="alert" className="text-sm font-medium text-overdue">
            {changed ? changedMessage : call.error}
          </p>
        )}
      </div>}
    </Dialog>
  );
}

/** `"2"` → `2`. `null` for anything that is not a whole number of boxes — never a defaulted 1. */
function readBoxCount(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return value > 0 ? value : null;
}
