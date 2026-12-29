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
import { useAction } from "@/features/settings/actionClient";
import type { SetShoppingRequestInput } from "@/server/actions/inventory/schemas";
import { setShoppingRequest } from "@/server/actions/inventory/stock";
import type { shoppingRequestOptions } from "@/server/queries/inventory/shopping";

type Item = ReturnType<typeof shoppingRequestOptions>[number];
type Draft = { item: Item | null; amount: string; accountId: string; dirty: boolean };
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
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [submitted, setSubmitted] = useState<SetShoppingRequestInput | null>(null);
  const [latest, setLatest] = useState<{ remainingMilli: number; version: string | null } | null>(null);
  const call = useAction(async (input: SetShoppingRequestInput) => {
    const result = await setShoppingRequest(input);
    if (!result.ok && result.error === "shopping_request_changed") {
      setLatest(currentShoppingRequest(result.details, input.partId));
    }
    return result;
  }, {
    successTitle: "Shopping list updated", showErrorToast: false,
    messages: { shopping_request_changed: "The shopping request changed while you were editing.", shopping_account_changed: shoppingAccountChanged,
      supply_counting_changed: countingChanged,
      shopping_part_unavailable: "This supply is no longer stocked. Choose another supply.",
      shopping_request_conflict: "A different quantity was already saved. Reopen the request to see it.",
      qty_not_whole_unit: "Enter a whole number for this supply." },
    onSuccess: () => { close(); router.refresh(); },
  });
  const uncertain = call.unconfirmed || call.error === shoppingAccountChanged;
  const stale = call.error === countingChanged;
  const item = draft?.item;
  const amount = readOptionalQuantity(draft?.amount ?? "", "positive");
  const error = amount.error ?? (item?.trackingMode === "discrete" && amount.qtyMilli !== null && !isWholeUnit(amount.qtyMilli) ? "Enter a whole number." : null);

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
  function submit(quantity: number) {
    if (!draft || !item || call.pending) return;
    const input = uncertain && submitted ? submitted : {
      partId: item.id, remainingMilli: quantity, expectedVersion: item.version,
      expectedQuantity: { unit: item.unit, trackingMode: item.trackingMode },
      expectedAccountId: draft.accountId, requestId: call.idempotencyKey,
    };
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
        setDraft({ item: chosen, amount: draftAmount(chosen), accountId, dirty: false });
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
      description="Choose how much to buy this time. Recurring restock settings stay the same."
      footer={<>
        {item?.version && !uncertain && !stale && <Button variant="ghost" disabled={call.pending || !!latest} onClick={() => submit(0)}>Remove request</Button>}
        <Button variant="ghost" disabled={call.pending} onClick={() => uncertain || stale ? setOpen(false) : close()}>{uncertain || stale ? "Close for now" : "Cancel"}</Button>
        {stale ? <Button onClick={() => { close(); router.refresh(); }}>Discard and refresh</Button> :
          <Button variant="primary" loading={call.pending} disabled={!uncertain && (!item || !!error || amount.qtyMilli === null || !!latest)}
            onClick={() => submit(amount.qtyMilli ?? 0)}>{uncertain ? "Confirm request" : item?.version ? "Save quantity" : "Add to list"}</Button>}
      </>}>
      {draft && <div className="space-y-4">
        {pinned && item ? <p className="font-semibold">{item.name}</p> :
          <Field label="Supply">{({ id }) => <Select id={id} value={item?.id ?? ""} placeholder="Choose a supply…" disabled={call.pending || uncertain}
            options={options.map(option => ({ value: option.id, label: option.name, hint: [option.spec, option.productCode].filter(Boolean).join(" · ") || undefined }))}
            onValueChange={value => {
              const selected = options.find(option => option.id === value) ?? null;
              setDraft({ ...draft, item: selected, amount: draftAmount(selected), dirty: true });
              setLatest(null); call.reset();
            }} />}</Field>}
        {!pinned && !item && <Link href="/supplies/new" scroll={false} onClick={close} className="text-sm text-accent-text underline">Create a new supply</Link>}
        {item && <Field label="Quantity to buy" help={item.isKit ? "Kits" : item.unit} error={error ?? undefined}>{({ id, describedBy }) =>
          <Input id={id} inputMode="decimal" aria-describedby={describedBy} value={draft.amount} disabled={call.pending || uncertain || stale || !!latest}
            onChange={event => setDraft({ ...draft, amount: event.target.value, dirty: true })} />
        }</Field>}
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
