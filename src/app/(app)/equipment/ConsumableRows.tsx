import { Plus, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { CONSUMABLE_ROLES, type ConsumableRole, type PartTrackingMode, type PartUnit } from "@/db/schema";
import { CONSUMABLE_ROLE_LABEL } from "@/features/assets/labels";
import { formatQuantity, isWholeUnit, readRowQuantity } from "@/features/inventory/units";
import { Button, Field, IconButton, Input, Select, Textarea } from "@/ui";

export type ConsumableOption = {
  value: string;
  label: string;
  hint?: string;
  unit: PartUnit;
  trackingMode: PartTrackingMode;
  isKit: boolean;
};

export type SavedConsumable = {
  partId: string;
  partName: string;
  role: ConsumableRole;
  qtyMilli: number;
  notes: string | null;
  unit: PartUnit;
  isKit: boolean;
};

export type ConsumableRowDraft = {
  partId: string;
  role: ConsumableRole | "";
  qty: string;
  notes?: string;
  expectedUnit?: PartUnit;
};

type ConsumableInput = {
  partId: string;
  role: ConsumableRole;
  qtyMilli: number;
  notes?: string | null;
  expectedUnit?: PartUnit;
};

const roles = CONSUMABLE_ROLES.map(role => ({ value: role, label: CONSUMABLE_ROLE_LABEL[role] }));
export const CONSUMABLE_LIMIT = 30;

export const consumableMessages = {
  duplicate_consumable: "This item already has this role.",
  consumable_unavailable: "A supply is no longer available. Review the items in What it consumes.",
  consumable_unit_changed: "The unit for a supply changed. Check its amount per change.",
  qty_not_whole_unit: "Use a whole number for supplies counted in whole units.",
};

// Both editors save the entire list. An incomplete row must never silently become a deletion.
export function readConsumableRows(
  rows: readonly ConsumableRowDraft[],
  parts: readonly ConsumableOption[],
  initial: readonly SavedConsumable[] = [],
) {
  const values: ConsumableInput[] = [];
  const fields = rows.map(({ partId, role, qty, notes = "", expectedUnit }, index) => {
    const part = parts.find(option => option.value === partId);
    const saved = initial.find(line => line.partId === partId && line.role === role);
    const amount = readRowQuantity(qty);
    const sameNotes = notes === (saved?.notes ?? "");
    const unchanged = saved && amount.qtyMilli === saved.qtyMilli && sameNotes;
    const archived = !part && unchanged ? saved : undefined;
    const duplicate = rows.some((row, i) => i < index && row.partId === partId && row.role === role);
    const whole = part?.trackingMode === "discrete";
    const fractional = whole && amount.qtyMilli !== null && !isWholeUnit(amount.qtyMilli);
    const errors = {
      part: !partId ? "Choose an item." : !part && !archived ? "Choose an available item."
        : part && expectedUnit && expectedUnit !== part.unit ? "The unit changed. Choose the item again and check the amount." : null,
      role: !role ? "Choose a role." : duplicate ? consumableMessages.duplicate_consumable : null,
      qty: fractional && !unchanged ? "Use a whole number." : amount.error,
      notes: !sameNotes && notes.trim().length > 500 ? "Use at most 500 characters." : null,
    };
    if (role && amount.qtyMilli !== null && !Object.values(errors).some(Boolean)) {
      values.push({
        partId, role, qtyMilli: amount.qtyMilli,
        ...(sameNotes ? {} : { notes: notes.trim() || null }),
        ...(part ? { expectedUnit: part.unit } : {}),
      });
    }
    return { part, archived, errors, whole, fractional };
  });
  return { fields, values: values.length === rows.length && rows.length <= CONSUMABLE_LIMIT ? values : null };
}

export function ConsumableRows({
  rows, parts, reading, creating = false, disabled, onChange, newSupply,
}: {
  rows: readonly ConsumableRowDraft[];
  parts: readonly ConsumableOption[];
  reading: ReturnType<typeof readConsumableRows>;
  creating?: boolean;
  disabled: boolean;
  onChange: (rows: ConsumableRowDraft[]) => void;
  newSupply?: ReactNode;
}) {
  const change = (next: ConsumableRowDraft[]) => { if (!disabled) onChange(next); };
  return <div className="flex min-w-0 flex-col gap-3">
    {rows.length === 0 && <p className="text-sm text-ink-3">
      {parts.length ? "No supplies selected." : newSupply
        ? "Create a supply here, then choose its role for this unit." : "Add items in Supplies to use them here."}
    </p>}
    {reading.fields.map(({ part, archived, errors, whole, fractional }, index) => {
      const row = rows[index]!;
      const patch = (fields: Partial<ConsumableRowDraft>) =>
        change(rows.map((entry, i) => i === index ? { ...entry, ...fields } : entry));
      const remove = <IconButton label="Remove this line" disabled={disabled}
        icon={<Trash2 aria-hidden="true" />} onClick={() => change(rows.filter((_, i) => i !== index))} />;
      if (archived) return <div key={index} className="flex items-start justify-between gap-2 rounded-md border border-line p-3">
        <div className="min-w-0 break-words text-sm">
          <p className="font-medium text-ink">{archived.partName} · Archived</p>
          <p>{CONSUMABLE_ROLE_LABEL[archived.role]} · {formatQuantity(archived.qtyMilli, archived.unit, archived.isKit)} per change</p>
          {archived.notes && <p className="whitespace-pre-wrap">{archived.notes}</p>}
        </div>
        {remove}
      </div>;
      const unit = part?.isKit ? "kits" : part?.unit;
      return <div key={index} role="group" aria-label={`Supply ${index + 1}`}
        className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)_auto] items-start gap-2 border-b border-line pb-3 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_7rem_auto]">
        <Field label="Item" className="col-span-3 min-w-0 sm:col-span-1" error={row.role || row.partId ? errors.part : undefined}>
          {({ id, describedBy, invalid }) => <Select id={id} disabled={disabled} invalid={invalid}
            describedBy={describedBy} ariaLabel={creating ? "Item this equipment consumes" : "Item this unit consumes"}
            value={row.partId} options={parts} placeholder="Choose an item…"
            onValueChange={partId => patch({ partId, expectedUnit: parts.find(option => option.value === partId)?.unit })} />}
        </Field>
        <Field label="Role" className="min-w-0" error={row.partId ? errors.role : undefined}>
          {({ id, describedBy, invalid }) => <Select id={id} disabled={disabled} invalid={invalid}
            describedBy={describedBy} ariaLabel="What role it plays" value={row.role} options={roles}
            placeholder="Choose role…" onValueChange={role => patch({ role: role as ConsumableRole })} />}
        </Field>
        <Field label="Per change" className="min-w-0" error={errors.qty}
          help={fractional && !errors.qty ? "Saved fraction. Use a whole number when changing this line." : undefined}>
          {({ id, describedBy, invalid, errorId }) => <Input id={id} disabled={disabled}
            aria-describedby={describedBy} aria-invalid={invalid || undefined} aria-errormessage={errorId}
            aria-label="How many it takes" aria-description={unit ? `Per change, in ${unit}` : undefined}
            inputMode={whole ? "numeric" : "decimal"} value={row.qty}
            className="h-11 md:h-9" trailing={unit && <span className="text-xs text-ink-2">{unit}</span>}
            onChange={event => patch({ qty: event.target.value })} />}
        </Field>
        <div className="mt-6">{remove}</div>
        <Field label="Consumable notes" hideLabel className="col-span-full min-w-0" error={errors.notes}>
          {({ id, describedBy, invalid, errorId }) => <Textarea id={id} disabled={disabled} rows={1}
            aria-describedby={describedBy} aria-invalid={invalid || undefined} aria-errormessage={errorId}
            placeholder="Notes (optional)" className="min-h-11 md:min-h-9" value={row.notes ?? ""}
            onChange={event => patch({ notes: event.target.value })} />}
        </Field>
      </div>;
    })}
    {rows.some(row => row.role === "battery") && <p className="text-xs leading-5 text-ink-2">
      Battery alerts use all listed batteries together, including for open tasks. This replaces the rule’s default.
      Saving here leaves stock unchanged.
    </p>}
    <div className="flex flex-wrap items-center gap-2">
      {rows.length >= CONSUMABLE_LIMIT ? <p className="text-sm text-ink-2">You can save up to {CONSUMABLE_LIMIT} lines.</p> :
        parts.length > 0 && <Button type="button" className="min-h-11 md:min-h-8" size="sm" disabled={disabled}
          icon={<Plus aria-hidden="true" />} onClick={() => change([...rows, { partId: "", role: "", qty: "1" }])}>
          {creating ? "Add a consumable" : "Add a line"}
        </Button>}
      {newSupply}
    </div>
  </div>;
}
