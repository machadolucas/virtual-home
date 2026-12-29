"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ShoppingCart } from "lucide-react";
import { Button, Dialog, Field, Input, Select } from "@/ui";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { formatMilli, formatQuantity, isWholeUnit, readOptionalQuantity } from "@/features/inventory/units";
import { countingChanged, currentShoppingRequest, shoppingAccountChanged } from "@/features/inventory/shoppingRequest";
import { useAction, type ActionResult } from "@/features/settings/actionClient";
import { searchTerms } from "@/features/search/terms";
import { createSupplyForShopping } from "@/server/actions/inventory/parts";
import type { PartUnit } from "@/db/schema/inventory";
import type { SetShoppingRequestInput } from "@/server/actions/inventory/schemas";
import { setShoppingRequest } from "@/server/actions/inventory/stock";
import type { shoppingRequestOptions } from "@/server/queries/inventory/shopping";

type Item = ReturnType<typeof shoppingRequestOptions>[number];
type NewSupply = { name: string; unit: PartUnit };
type Draft = {
  item: Item | null; amount: string; accountId: string; dirty: boolean; supply?: NewSupply;
  pausedSupply?: { supply: NewSupply; amount: string };
};
type Submission = SetShoppingRequestInput | (NewSupply & { remainingMilli: number; expectedAccountId: string; requestId: string });
const unitNames: Record<PartUnit, string> = {
  pcs: "Pieces", l: "Litres (l)", ml: "Millilitres (ml)", m: "Metres (m)", kg: "Kilograms (kg)", g: "Grams (g)",
};
const nameKey = (name: string) => searchTerms(name).join(" ");
const Context = createContext<{
  start: (id: string | undefined, button: HTMLButtonElement) => void;
  parked: boolean;
  partId?: string;
} | null>(null);

export function ShoppingRequestButton({ partId, edit = false }: { partId?: string; edit?: boolean }) {
  const editor = useContext(Context);
  if (!editor) return null;
  const resume = editor.parked && (!partId || editor.partId === partId);
  return <Button size="sm" variant={edit ? "ghost" : "secondary"} disabled={editor.parked && !resume}
    icon={edit ? undefined : <ShoppingCart aria-hidden="true" />} onClick={event => editor.start(partId, event.currentTarget)}>
    {resume ? "Resume shopping request" : edit ? "Edit request" : "Add to shopping list"}
  </Button>;
}

function draftAmount(item: Item | null) {
  return item?.remainingMilli ? formatMilli(item.remainingMilli) : item?.trackingMode === "discrete" ? "1" : "";
}

// The editor stays mounted above changing list rows, including when a receipt clears the last row.
export function ShoppingRequestHost({ options, accountId, children }: { options: Item[]; accountId: string; children: ReactNode }) {
  const router = useRouter();
  const active = useRecordActivity();
  const scope = useRef<HTMLSpanElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const quantity = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [submitted, setSubmitted] = useState<Submission | null>(null);
  const [latest, setLatest] = useState<{ remainingMilli: number; version: string | null } | null>(null);
  const call = useAction(async (input: Submission): Promise<ActionResult<void>> => {
    if ("name" in input) {
      const saved = await createSupplyForShopping(input);
      if (!saved.ok && saved.error === "shopping_supply_exists") router.refresh();
      return saved.ok ? { ok: true, data: undefined } : saved;
    }
    const result = await setShoppingRequest(input);
    if (!result.ok && result.error === "shopping_request_changed") {
      setLatest(currentShoppingRequest(result.details, input.partId));
    }
    return result.ok ? { ok: true, data: undefined } : result;
  }, {
    successTitle: "Shopping list updated", showErrorToast: false,
    keepUnconfirmedOn: ["shopping_account_changed", "unauthorized"],
    messages: { shopping_request_changed: "The shopping request changed while you were editing.", shopping_account_changed: shoppingAccountChanged,
      supply_counting_changed: countingChanged,
      shopping_part_unavailable: "This supply is no longer stocked. Choose another supply.",
      shopping_supply_exists: "This supply already exists. Choose the saved one or enter a more specific name.",
      shopping_request_conflict: "A different quantity was already saved. Reopen the request to see it.",
      qty_not_whole_unit: "Enter a whole number for this supply." },
    onSuccess: () => { close(); router.refresh(); },
  });
  const uncertain = call.unconfirmed || call.error === shoppingAccountChanged;
  const stale = call.error === countingChanged;
  const item = draft?.item;
  const supply = draft?.supply;
  const key = supply && nameKey(supply.name);
  const matches = key ? options.filter(option => nameKey(option.name) === key) : [];
  const ready = supply ? !!supply.name.trim() && !matches.length : !!item;
  const discrete = supply ? supply.unit === "pcs" : item?.trackingMode === "discrete";
  const amount = readOptionalQuantity(draft?.amount ?? "", "positive");
  const error = amount.error ?? (discrete && amount.qtyMilli !== null && !isWholeUnit(amount.qtyMilli) ? "Enter a whole number." : null);

  useEffect(() => {
    const marker = scope.current;
    if (marker && draft?.dirty) markEditorDirty(marker);
    return () => { if (marker) clearEditorDirty(marker); };
  }, [draft?.dirty]);

  function close() {
    setOpen(false);
    setDraft(null);
    setSubmitted(null);
    setLatest(null);
  }
  function choose(selected: Item | null) {
    if (!draft || call.pending || uncertain) return;
    const carry = supply && selected && !selected.version && !selected.isKit && selected.unit === supply.unit;
    const pausedSupply = !selected && supply && draft.dirty ? { supply, amount: draft.amount } : undefined;
    setDraft({ accountId: draft.accountId, item: selected, amount: carry ? draft.amount : draftAmount(selected),
      dirty: Boolean(selected || pausedSupply), pausedSupply });
    setLatest(null);
    setSubmitted(null);
    call.reset();
  }
  function submit(quantity: number) {
    if (!draft || call.pending) return;
    const common = { remainingMilli: quantity, expectedAccountId: draft.accountId, requestId: call.idempotencyKey };
    const input = uncertain && submitted ? submitted : supply && ready && quantity > 0 ? {
      ...common, name: supply.name.trim(), unit: supply.unit,
    } : item ? {
      ...common, partId: item.id, expectedVersion: item.version,
      expectedQuantity: { unit: item.unit, trackingMode: item.trackingMode },
    } : null;
    if (!input) return;
    setSubmitted(input);
    setDraft({ ...draft, dirty: true });
    call.run(input);
  }
  return <Context.Provider value={{
    parked: Boolean(draft && !open), partId: item?.id,
    start: (id, button) => {
      opener.current = button;
      if (!draft) {
        const chosen = options.find(option => option.id === id) ?? null;
        setPinned(Boolean(chosen));
        setDraft(!options.length && !id
          ? { item: null, supply: { name: "", unit: "pcs" }, amount: "1", accountId, dirty: false }
          : { item: chosen, amount: draftAmount(chosen), accountId, dirty: false });
        call.reset();
      }
      setOpen(true);
    },
  }}>
    <span ref={scope} hidden data-unsaved />
    {children}
    <Dialog open={open && active} size="sm" returnFocusRef={opener} onOpenChange={next => {
      if (next || call.pending) return;
      if (draft?.dirty || uncertain) setOpen(false); else close();
    }} title={item?.version ? "Edit shopping request" : "Add to shopping list"}
      description={supply ? "Save a supply and request it once. Stock stays at zero until you record an arrival."
        : "Choose how much to buy this time. Recurring restock settings stay the same."}
      footer={<>
        {item?.version && !uncertain && !stale && <Button variant="ghost" disabled={call.pending || !!latest} onClick={() => submit(0)}>Remove request</Button>}
        <Button variant="ghost" disabled={call.pending} onClick={() => uncertain || stale ? setOpen(false) : close()}>{uncertain || stale ? "Close for now" : "Cancel"}</Button>
        {stale ? <Button onClick={() => { close(); router.refresh(); }}>Discard and refresh</Button> :
          <Button variant="primary" loading={call.pending} disabled={!uncertain && (!ready || !!error || amount.qtyMilli === null || !!latest)}
            onClick={() => submit(amount.qtyMilli ?? 0)}>{uncertain ? "Confirm request" : supply ? "Save supply and add to list" : item?.version ? "Save quantity" : "Add to list"}</Button>}
      </>}>
      {draft && <div className="space-y-4">
        {supply ? <>
          <Field label="Supply name" required>{({ id }) =>
            <Input id={id} autoFocus disabled={call.pending || uncertain} maxLength={200} value={supply.name}
              onKeyDown={event => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                if (ready) { quantity.current?.focus(); quantity.current?.select(); }
              }}
              onChange={event => {
                if (call.error) call.reset();
                setDraft({ ...draft, supply: { ...supply, name: event.target.value }, dirty: true });
              }} />
          }</Field>
          {!!matches.length && !uncertain && <div className="space-y-1">
            <p className="text-sm text-ink-2">Already saved. Choose a supply or enter a more specific name.</p>
            {matches.map(match => <Button key={match.id} className="h-auto min-h-11 max-w-full whitespace-normal text-left [overflow-wrap:anywhere]"
              disabled={call.pending} onClick={() => choose(match)}>
              Use {[match.name, match.spec, match.productCode, match.isKit ? "kit" : match.unit].filter(Boolean).join(" · ")}
            </Button>)}
          </div>}
          <Field label="Unit">{({ id }) =>
            <Select id={id} disabled={call.pending || uncertain} value={supply.unit}
              options={Object.entries(unitNames).map(([value, label]) => ({ value, label }))}
              onValueChange={unit => setDraft({ ...draft, supply: { ...supply, unit: unit as PartUnit }, dirty: true })} />
          }</Field>
        </> : pinned && item ? <p className="font-semibold">{item.name}</p> :
          <Field label="Supply">{({ id }) => <Select id={id} value={item?.id ?? ""} placeholder="Choose a supply…" disabled={call.pending || uncertain}
            options={options.map(option => ({ value: option.id, label: option.name, hint: [option.spec, option.productCode].filter(Boolean).join(" · ") || undefined }))}
            onValueChange={value => choose(options.find(option => option.id === value) ?? null)} />}</Field>}
        {!pinned && !item && !supply && <Button disabled={call.pending || uncertain}
          onClick={() => setDraft({ ...draft, ...(draft.pausedSupply ?? { supply: { name: "", unit: "pcs" }, amount: "1" }),
            pausedSupply: undefined })}>{draft.pausedSupply ? "Back to new supply" : "New supply"}</Button>}
        {(item || supply) && <Field label="Quantity to buy" help={item?.isKit ? "Kits" : item?.unit ?? supply?.unit} error={error ?? undefined}>{({ id, describedBy }) =>
          <Input ref={quantity} id={id} inputMode="decimal" aria-describedby={describedBy} value={draft.amount} disabled={call.pending || uncertain || stale || !!latest}
            onKeyDown={event => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing || event.repeat) return;
              event.preventDefault();
              if (ready && !error && amount.qtyMilli !== null) submit(amount.qtyMilli);
            }}
            onChange={event => setDraft({ ...draft, amount: event.target.value, dirty: true })} />
        }</Field>}
        {supply && !uncertain && !call.pending && <div className="flex flex-wrap items-center gap-x-3">
          {!!options.length && <Button size="sm" variant="ghost" onClick={() => choose(null)}>Choose existing supply</Button>}
          {!draft.dirty && <Link href="/supplies/new" scroll={false} onClick={close}
            className="inline-flex min-h-11 items-center text-sm text-accent-text underline">Full supply form</Link>}
        </div>}
        {call.error && <p role="alert" className="text-sm text-overdue">{call.error}</p>}
        {latest && item && <div className="space-y-2"><p>{latest.version ? `Now requested: ${formatQuantity(latest.remainingMilli, item.unit, item.isKit)}.` : "The request was cleared."}</p>
          <Button size="sm" onClick={() => {
            const updated = { ...item, ...latest };
            setDraft({ ...draft, item: updated, amount: draftAmount(updated), dirty: false });
            setLatest(null); setSubmitted(null); call.reset();
          }}>Load current request</Button></div>}
      </div>}
    </Dialog>
  </Context.Provider>;
}
