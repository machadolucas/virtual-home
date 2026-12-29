"use client";

import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { PackagePlus } from "lucide-react";
import type { PartTrackingMode, PartUnit } from "@/db/schema";
import { isValidLocalDate } from "@/domain/time";
import { formatDate } from "@/features/maintenance/dueDate";
import { Button, Dialog, Field, Input, Select, Textarea } from "@/ui";
import { formatMilli, formatQuantity, isWholeUnit, parseQuantityToMilli, readOptionalQuantity, readPrice } from "@/features/inventory/units";
import { useAction } from "@/features/settings/actionClient";
import { countingChanged, currentShoppingRequest, shoppingAccountChanged, type OutstandingRequest } from "@/features/inventory/shoppingRequest";
import type { AddPurchaseInput } from "@/server/actions/inventory/schemas";
import { addPurchase } from "@/server/actions/inventory/stock";

export interface ShoppingArrival {
  suggestedQtyMilli: number;
  packQtyMilli: number | null;
  packsNeeded: number | null;
  supplierName: string | null;
  supplierSku: string | null;
  defaultStoragePlaceId: string | null;
}

type Option = { value: string; label: string; hint?: string };

export interface PurchaseDialogProps {
  accountId: string;
  request: OutstandingRequest | null;
  partId: string;
  partName: string;
  unit: PartUnit;
  isKit: boolean;
  trackingMode: PartTrackingMode;
  tracksLots: boolean;
  storagePlaces: readonly Option[];
  defaultStoragePlaceId?: string | null;
  lots: readonly Option[];
  today: string;
  shopping?: {
    open: boolean;
    arrival: ShoppingArrival;
    onDismiss: (keepDraft: boolean) => void;
    onRecorded: () => void;
    returnFocusRef: RefObject<HTMLElement | null>;
  };
}

const NO_LOT = "__none";
const NEW_LOT = "__new_lot";
const NO_STORAGE = "__no_storage";
const OPTIONAL_FIELDS = ["lotId", "storagePlaceId", "unitPriceCents", "occurredOn", "notes"];

export function PurchaseDialog(current: PurchaseDialogProps) {
  // Shopping pins the receipt above its rows. Direct purchases also keep
  // their original item, units and account while the editor is parked.
  const [reviewed, setReviewed] = useState(current);
  const props = current.shopping ? current : reviewed;
  const router = useRouter();
  const shopping = props.shopping;
  const active = useRecordActivity();
  const draftScope = useRef<HTMLSpanElement>(null);
  const quantityInput = useRef<HTMLInputElement>(null);
  const optionalDetails = useRef<HTMLDetailsElement | null>(null);
  const detailsExpanded = useRef(false);
  const restoreDetails = useCallback((element: HTMLDetailsElement | null) => {
    optionalDetails.current = element;
    if (element) element.open = detailsExpanded.current;
  }, []);
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState(props.request);
  const [applyRequest, setApplyRequest] = useState(true);
  const [changedRequest, setChangedRequest] = useState<ReturnType<typeof currentShoppingRequest>>(null);
  const [submitted, setSubmitted] = useState<AddPurchaseInput | null>(null);
  const [parked, setParked] = useState(false);
  const [qty, setQty] = useState(shopping ? "" : "1");
  const [lotId, setLotId] = useState(NO_LOT);
  const [lotLabel, setLotLabel] = useState("");
  const [lotExpiry, setLotExpiry] = useState("");
  const [fullSize, setFullSize] = useState("");
  const [labelBlurred, setLabelBlurred] = useState(false);
  const [sizeBlurred, setSizeBlurred] = useState(false);
  const [duplicateLot, setDuplicateLot] = useState<Option | null>(null);
  const [placeId, setPlaceId] = useState(NO_LOT);
  const [priceText, setPriceText] = useState("");
  const [occurredOn, setOccurredOn] = useState(props.today);
  const [notes, setNotes] = useState("");

  const newLot = lotId === NEW_LOT;
  const needsSize = props.trackingMode === "estimated";
  const size = readOptionalQuantity(fullSize, needsSize ? "positive" : "nonnegative");
  const sizeError = size.error ?? (needsSize && size.qtyMilli === null ? "Enter the full size of this container." : null);
  const labelError = lotLabel.trim() === "" ? "Enter a label for the lot." : null;
  const expiryError = lotExpiry && !isValidLocalDate(lotExpiry) ? "Enter a valid expiry date." : null;
  const lotError = newLot && Boolean(sizeError || labelError || expiryError);
  const visibleLotError = newLot && (expiryError || (labelBlurred && labelError) || (sizeBlurred && sizeError));
  const lots = duplicateLot && !props.lots.some(lot => lot.value === duplicateLot.value)
    ? [...props.lots, duplicateLot] : props.lots;
  const offerLots = props.tracksLots || lots.length > 0;
  const price = readPrice(priceText);
  const quantity = parseQuantityToMilli(qty);
  const quantityError = qty.trim() === "" ? null :
    quantity === null ? "Enter a valid quantity with up to three decimal places." :
      quantity <= 0 ? "Enter more than zero." :
        props.trackingMode === "discrete" && !isWholeUnit(quantity) ? "Enter a whole number." : null;
  const receiptDate = occurredOn || (shopping ? props.today : undefined);
  const dateError = shopping && receiptDate && (!isValidLocalDate(receiptDate) || receiptDate > props.today)
    ? "Enter a valid date on or before today." : null;
  const amountUnit = props.isKit ? "kits" : props.unit;
  const reviewedStorage = shopping?.arrival.defaultStoragePlaceId ?? null;
  const storagePlaceId = placeId === NO_STORAGE ? null : placeId === NO_LOT ? reviewedStorage : placeId;
  const displayedStorage = shopping || placeId !== NO_LOT ? storagePlaceId : props.defaultStoragePlaceId ?? null;

  function resetDirectReceipt() {
    setParked(false);
    setReviewed(current);
    setRequest(current.request);
    setApplyRequest(true);
    setChangedRequest(null);
    setSubmitted(null);
    setQty("1");
    setPriceText("");
    setNotes("");
    setOccurredOn(current.today);
    setLotId(NO_LOT);
    setLotLabel("");
    setLotExpiry("");
    setFullSize("");
    setLabelBlurred(false);
    setSizeBlurred(false);
    setDuplicateLot(null);
    setPlaceId(NO_LOT);
    detailsExpanded.current = false;
  }

  // A second member may have added this label after the shopping receipt took its snapshot.
  const submitPurchase = useCallback(async (input: AddPurchaseInput) => {
    const result = await addPurchase(input);
    if (!result.ok && result.error === "shopping_request_changed") {
      setChangedRequest(currentShoppingRequest(result.details, input.partId));
    }
    if (!result.ok && result.error === "lot_label_in_use") {
      const match = result.details as { id?: unknown; label?: unknown } | undefined;
      if (typeof match?.id === "string" && typeof match.label === "string") {
        setDuplicateLot({ value: match.id, label: match.label });
      }
      if (optionalDetails.current) optionalDetails.current.open = true;
    }
    return result;
  }, []);
  const call = useAction(submitPurchase, {
    successTitle: "Purchase recorded",
    showErrorToast: false,
    messages: {
      shopping_request_changed: "The one-time quantity changed. Review it before recording this receipt.",
      shopping_account_changed: shoppingAccountChanged,
      supply_counting_changed: countingChanged,
      purchase_request_conflict: shopping
        ? "This submission already recorded different purchase details. Open the supply and check its stock movements before recording another receipt."
        : "This submission already recorded different purchase details. Reload this item and check its ledger before recording another purchase.",
    },
    successDescription: (data) =>
      `${formatQuantity(data.qtyMilli, props.unit, props.isKit)} added to ${props.partName}.`,
    onSuccess: () => {
      if (shopping) shopping.onRecorded();
      else {
        setOpen(false);
        resetDirectReceipt();
      }
      router.refresh();
    },
  });

  const uncertain = call.unconfirmed || call.error === shoppingAccountChanged;
  const stale = call.error === countingChanged;
  const future = Boolean(receiptDate && receiptDate > props.today);
  const edited = !applyRequest || changedRequest !== null || qty !== (shopping ? "" : "1") || lotId !== NO_LOT || placeId !== NO_LOT ||
    priceText !== "" || occurredOn !== props.today || notes !== "";
  const protectReceipt = !shopping && (open || parked) && (edited || uncertain || stale || call.pending);
  useEffect(() => {
    const scope = draftScope.current;
    if (!scope || !protectReceipt) return;
    markEditorDirty(scope);
    return () => clearEditorDirty(scope);
  }, [protectReceipt]);
  const matchingLot = newLot && duplicateLot?.label === lotLabel.trim() ? duplicateLot : null;
  const fieldError = (name: string): string | undefined => call.fieldErrors[name]?.[0];
  const optionalError = visibleLotError || Boolean(fieldError("newLot")) || price.error !== null || dateError !== null ||
    OPTIONAL_FIELDS.some((field) => call.fieldErrors[field]?.length);
  useEffect(() => {
    if (optionalError && optionalDetails.current) optionalDetails.current.open = true;
  }, [optionalError, call.fieldErrors]);
  const dismiss = (cancel = false) => {
    if (call.pending) return;
    detailsExpanded.current = optionalDetails.current?.open ?? false;
    if (shopping) {
      shopping.onDismiss(uncertain || (!cancel && (edited || stale)));
    } else {
      setOpen(false);
      setParked(edited || uncertain || stale);
      if (cancel && !uncertain) {
        call.reset();
        resetDirectReceipt();
      }
    }
  };

  const otherFields = (
    <>
      {offerLots && (
        <Field
          label="Which lot"
          help="Leave unset if this arrival is not a tracked lot."
          error={fieldError("lotId")}
        >
          {({ id, describedBy, invalid }) => (
            <Select
              id={id}
              describedBy={describedBy}
              invalid={invalid}
              value={lotId}
              onValueChange={setLotId}
              options={[
                { value: NO_LOT, label: "No particular lot" },
                ...(props.tracksLots ? [{ value: NEW_LOT, label: "New lot" }] : []),
                ...lots,
              ]}
            />
          )}
        </Field>
      )}

      {newLot && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Lot label" required help="Use the batch code or a name for this container."
            error={(labelBlurred ? labelError : null) ?? fieldError("newLot")}>
            {({ id, describedBy, invalid }) => <Input id={id} value={lotLabel} maxLength={120} onBlur={() => setLabelBlurred(true)}
              aria-describedby={describedBy} aria-invalid={invalid || undefined}
              onChange={event => setLotLabel(event.target.value)} />}
          </Field>
          <Field label="Expires on" error={expiryError}>
            {({ id, describedBy, invalid }) => <Input id={id} type="date" value={lotExpiry}
              aria-describedby={describedBy} aria-invalid={invalid || undefined}
              onChange={event => setLotExpiry(event.target.value)} />}
          </Field>
          {needsSize && <Field label="Full size of the container" required help="Use the capacity printed on the container."
            error={sizeBlurred ? sizeError : null}>
            {({ id, describedBy, invalid }) => <Input id={id} inputMode="decimal" value={fullSize} onBlur={() => setSizeBlurred(true)}
              aria-describedby={describedBy} aria-invalid={invalid || undefined}
              trailing={<span className="text-xs text-ink-3">{props.unit}</span>}
              onChange={event => setFullSize(event.target.value)} />}
          </Field>}
        </div>
      )}

      {props.storagePlaces.length === 0 && !reviewedStorage ? null : (
        <Field
          label="Where it went"
          help={shopping ? "This location is saved with the receipt." : "Defaults to the item's usual place."}
          error={fieldError("storagePlaceId")}
        >
          {({ id, describedBy, invalid }) => (
            <Select
              id={id}
              describedBy={describedBy}
              invalid={invalid}
              value={placeId}
              onValueChange={setPlaceId}
              options={shopping ? [
                { value: NO_LOT, label: reviewedStorage
                  ? props.storagePlaces.find(place => place.value === reviewedStorage)?.label ?? "Recorded shelf"
                  : "No storage place" },
                ...props.storagePlaces.filter(place => place.value !== reviewedStorage),
                ...(reviewedStorage ? [{ value: NO_STORAGE, label: "No storage place" }] : []),
              ] : [{ value: NO_LOT, label: "The usual place" }, ...props.storagePlaces]}
            />
          )}
        </Field>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Unit price"
          help="Optional. Per unit, not per order."
          error={price.error ?? fieldError("unitPriceCents")}
        >
          {({ id, describedBy, invalid, errorId }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              aria-errormessage={errorId}
              value={priceText}
              onChange={(event) => setPriceText(event.target.value)}
              inputMode="decimal"
              placeholder="12,90"
            />
          )}
        </Field>
        <Field
          label="When it arrived"
          help="Use the date you received the item."
          error={dateError ?? fieldError("occurredOn")}
        >
          {({ id, describedBy, invalid, errorId }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              aria-errormessage={errorId}
              type="date"
              value={occurredOn}
              max={shopping ? props.today : undefined}
              onChange={(event) => setOccurredOn(event.target.value)}
            />
          )}
        </Field>
      </div>

      <Field
        label="Note"
        error={fieldError("notes")}
      >
        {({ id, describedBy, invalid, errorId }) => (
          <Textarea
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            aria-errormessage={errorId}
            rows={2}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            placeholder="Bought two so there is a spare."
          />
        )}
      </Field>
    </>
  );

  return (
    <>
    {!shopping && <span ref={draftScope} data-unsaved hidden />}
    <Dialog
      open={shopping?.open ?? (active && open)}
      onOpenChange={(next) => {
        if (next) {
          if (!shopping && !parked) resetDirectReceipt();
          setOpen(true);
        } else dismiss();
      }}
      returnFocusRef={shopping?.returnFocusRef}
      onOpenAutoFocus={(event) => {
        if (!uncertain && quantityInput.current) {
          event.preventDefault();
          quantityInput.current.focus();
        }
      }}
      trigger={shopping ? undefined : (
        <Button variant="primary" size="sm" icon={<PackagePlus aria-hidden="true" />}>
          Add purchase
        </Button>
      )}
      title={shopping ? `Record arrival for ${props.partName}` : "Record a purchase"}
      description={shopping
        ? "Enter what actually arrived. Confirming adds it to stock."
        : `Add what arrived to the stock of ${props.partName}.`}
      footer={
        <>
          <Button variant="ghost" onClick={() => dismiss(!stale)} disabled={call.pending}>
            {stale ? "Close for now" : uncertain ? "Close" : "Cancel"}
          </Button>
          {stale ? <Button onClick={() => { dismiss(true); router.refresh(); }}>Discard and refresh</Button> :
          <Button
            variant="primary"
            loading={call.pending}
            disabled={!uncertain && (changedRequest !== null || lotError || price.error !== null || quantity === null || quantityError !== null || dateError !== null)}
            onClick={() => {
              if (uncertain && submitted) { call.run(submitted); return; }
              if (changedRequest || lotError || quantity === null || quantityError !== null || price.error !== null || dateError !== null) return;
              const input = {
                partId: props.partId,
                expectedAccountId: props.accountId,
                expectedQuantity: { unit: props.unit, trackingMode: props.trackingMode },
                ...(applyRequest && request && !future ? { shoppingRequestVersion: request.version } : {}),
                qtyMilli: quantity,
                lotId: newLot || lotId === NO_LOT ? null : lotId,
                ...(newLot ? { newLot: { label: lotLabel.trim(), expiresOn: lotExpiry || null, initialQtyMilli: size.qtyMilli } } : {}),
                storagePlaceId,
                ...(shopping && storagePlaceId === null ? { leaveStorageUnset: true as const } : {}),
                unitPriceCents: price.cents,
                occurredOn: receiptDate,
                notes,
                requestId: call.idempotencyKey,
              };
              setSubmitted(input);
              call.run(input);
            }}
          >
            {uncertain ? "Confirm purchase" : shopping ? "Record receipt" : "Record it"}
          </Button>}
        </>
      }
    >
      <fieldset disabled={call.pending || uncertain || stale} className="flex min-w-0 flex-col gap-4">
        <Field
          label="How much arrived"
          required
          help={`In ${amountUnit}. ${props.trackingMode === "discrete" ? "Whole units only." : "Up to three decimal places."}`}
          error={quantityError ?? fieldError("qtyMilli")}
        >
          {({ id, describedBy, invalid, errorId }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              aria-errormessage={errorId}
              ref={quantityInput}
              value={qty}
              onChange={(event) => setQty(event.target.value)}
              inputMode="decimal"
              autoFocus
              trailing={<span className="text-xs text-ink-3">{amountUnit}</span>}
            />
          )}
        </Field>

        {request && (future ? <p>This future delivery keeps the one-time request on Shopping.</p> :
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={applyRequest}
            onChange={event => setApplyRequest(event.target.checked)} />
            Count this arrival toward the one-time request for {formatQuantity(request.remainingMilli, props.unit, props.isKit)}.
          </label>)}
        {shopping && request?.version === props.request?.version ? (
          <ArrivalContext
            arrival={shopping.arrival}
            unit={props.unit}
            isKit={props.isKit}
            trackingMode={props.trackingMode}
            setQty={setQty}
          />
        ) : null}
        <details
          ref={restoreDetails}
          className="rounded-md border border-line"
        >
          <summary className="cursor-pointer rounded-md px-3 py-2 focus-visible:outline-2 focus-visible:outline-offset-2">
            <span className="font-medium text-ink">Receipt details</span>
            {offerLots ? (
              <span className="ml-2 text-xs text-accent-text">
                {lotId === NO_LOT ? "Choose a lot" : newLot ? lotLabel.trim() || "New lot" : `Lot: ${lots.find((lot) => lot.value === lotId)?.label ?? "Selected lot"}`}
              </span>
            ) : null}
            {optionalError ? <span className="ml-2 text-xs text-overdue">Check receipt details</span> : null}
            <span className="block text-xs leading-5 text-ink-3">
              {receiptDate && !dateError ? (
                <>Date: {receiptDate === props.today ? "Today, " : ""}{formatDate(receiptDate)} · </>
              ) : null}
              {storageSummary(props.storagePlaces, displayedStorage, !shopping && placeId === NO_LOT)}
              {price.cents === null ? "" : ` · Unit price: ${(price.cents / 100).toFixed(2)}`}
              {notes.trim() === "" ? "" : " · Note added"}
            </span>
          </summary>
          <div className="flex flex-col gap-4 px-3 pb-3 pt-1">{otherFields}</div>
        </details>

        {call.error === null ? null : (
          <div className="space-y-2">
            <p role="alert" className="text-sm font-medium text-overdue">{call.error}</p>
            {changedRequest && <Button size="sm" onClick={() => {
              setRequest(changedRequest.version === null ? null : { version: changedRequest.version, remainingMilli: changedRequest.remainingMilli });
              setChangedRequest(null);
              call.reset();
            }}>{changedRequest.version === null ? "Continue with stock only" : `Use current request of ${formatQuantity(changedRequest.remainingMilli, props.unit, props.isKit)}`}</Button>}
            {matchingLot && !uncertain && (
              <Button type="button" size="sm" variant="secondary" disabled={call.pending} onClick={() => {
                setLotId(matchingLot.value);
                call.reset();
              }}>
                Use existing lot {matchingLot.label}
              </Button>
            )}
          </div>
        )}
      </fieldset>
    </Dialog>
    </>
  );
}

function ArrivalContext({ arrival, unit, isKit, trackingMode, setQty }: {
  arrival: ShoppingArrival;
  unit: PartUnit;
  isKit: boolean;
  trackingMode: PartTrackingMode;
  setQty: (amount: string) => void;
}) {
  const { suggestedQtyMilli, packQtyMilli, packsNeeded, supplierName, supplierSku } = arrival;
  const packTotal = packQtyMilli !== null && packsNeeded !== null ? packQtyMilli * packsNeeded : null;
  const validQty = (value: number): boolean =>
    Number.isSafeInteger(value) && value > 0 && (trackingMode !== "discrete" || isWholeUnit(value));
  const suggested = validQty(suggestedQtyMilli);
  const pack = packTotal !== null && packQtyMilli !== null && validQty(packTotal) && validQty(packQtyMilli);
  const label = (value: number) => formatQuantity(value, unit, isKit);

  return (
    <div className="flex flex-col gap-2 rounded-md border border-line bg-surface-2 p-3 text-xs">
      {suggested ? null : <p>Suggested quantity: {label(suggestedQtyMilli)}</p>}
      {pack ? <p>{packsNeeded} {packsNeeded === 1 ? "pack" : "packs"} of {label(packQtyMilli)} = {label(packTotal)}</p> : null}
      {supplierName !== null ? (
        <p>Listed supplier: {supplierName}{supplierSku === null ? "" : ` · SKU ${supplierSku}`}</p>
      ) : null}
      {suggested || pack ? <div className="flex flex-wrap gap-2">
        {suggested ? (
          <Button type="button" size="sm" variant="secondary" onClick={() => setQty(formatMilli(suggestedQtyMilli))}>
            Use suggested {label(suggestedQtyMilli)}
          </Button>
        ) : null}
        {pack && packTotal !== suggestedQtyMilli ? (
          <Button type="button" size="sm" variant="secondary" onClick={() => setQty(formatMilli(packTotal))}>
            Use pack total {label(packTotal)}
          </Button>
        ) : null}
      </div> : null}
    </div>
  );
}

function storageSummary(places: readonly Option[], placeId: string | null, usual = false): string {
  if (placeId === null) return "No storage place set";
  const label = places.find(place => place.value === placeId)?.label;
  if (!label) return usual ? "Use the item's usual storage" : "Storage place unavailable";
  return `${usual ? "Usual storage" : "Storage"}: ${label}`;
}
