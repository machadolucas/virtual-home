import { Trash2 } from "lucide-react";
import { useId, useRef, type RefCallback } from "react";
import type { PartTrackingMode, PartUnit } from "@/db/schema/inventory";
import { formatMilli, formatQuantity, isWholeUnit, parseQuantityToMilli } from "@/features/inventory/units";
import { Checkbox, Field, IconButton, Input, Select } from "@/ui";

type Counting = { unit: PartUnit; isKit?: boolean; trackingMode?: PartTrackingMode };
export type SupplyOption = Counting & { value: string; label: string; hint?: string };
export type SupplyLine = {
  partId: string;
  qtyMilli: number;
  isRequired: boolean;
  amountText?: string;
  notes?: string | null;
  partName?: string;
  archived?: boolean;
  savedQtyMilli?: number;
  savedRequired?: boolean;
  expectedUnit?: Counting;
  pickedFor?: { target: string; label: string; name: string; unit: PartUnit; isKit: boolean; reviewedTarget?: string };
};

const maximum = 1_000_000_000;

/** The parent keeps the actual text through collapsed panels and parked records.
 * An invalid edit must block Save even if the previous quantity was valid. */
export function changeSupplyAmount(line: SupplyLine, amountText: string): SupplyLine {
  if (line.archived) return line;
  const parsed = parseQuantityToMilli(amountText);
  return { ...line, amountText, qtyMilli: parsed !== null && parsed > 0 && parsed <= maximum ? parsed : line.qtyMilli };
}

function amountError(line: SupplyLine) {
  const value = line.amountText === undefined ? line.qtyMilli : parseQuantityToMilli(line.amountText);
  if (value === null || !Number.isInteger(value) || value <= 0) return "Enter a positive amount with up to three decimal places.";
  if (value > maximum) return "Use at most 1,000,000.";
  if (value !== line.qtyMilli) return "Check the amount again.";
  const unchanged = value === line.savedQtyMilli && line.isRequired === line.savedRequired;
  if (line.archived && !unchanged) return "Keep the saved amount or remove this archived item.";
  if (line.expectedUnit?.trackingMode === "discrete" && !isWholeUnit(value) && !unchanged) {
    return "Use a whole number.";
  }
}

export function validAmounts(lines: readonly SupplyLine[]) {
  return lines.every(line => !amountError(line));
}

function AmountRow({ line, part, onChange, remove, inputRef }: {
  line: SupplyLine;
  part?: SupplyOption;
  onChange: (line: SupplyLine) => void;
  remove: () => void;
  inputRef: RefCallback<HTMLInputElement>;
}) {
  const nameId = useId();
  const name = line.partName ?? line.pickedFor?.name ?? part?.label ?? "Unavailable supply";
  const counted = line.expectedUnit ?? line.pickedFor ?? part;
  const unit = counted?.isKit ? "kits" : counted?.unit;
  const error = amountError(line);
  const whole = line.expectedUnit?.trackingMode === "discrete";
  const legacy = whole && !isWholeUnit(line.qtyMilli) && !error;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line py-2 last:border-b-0">
      <div className="min-w-0 flex-1 basis-44 text-sm [overflow-wrap:anywhere]">
        <span id={nameId} className="font-medium text-ink">{name}</span>
        {line.archived && <span className="text-ink-3"> · Archived</span>}
        {line.notes && <p className="whitespace-pre-wrap text-xs leading-5 text-ink-2">{line.notes}</p>}
      </div>
      <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
        {line.archived
          ? <span className="vh-tnum flex-1 text-sm text-ink-2">
              {counted ? formatQuantity(line.qtyMilli, counted.unit, counted.isKit) : formatMilli(line.qtyMilli)}
              {line.isRequired ? " · Required" : " · Optional"}
            </span>
          : <>
              <Field hideLabel label={`Quantity of ${name}${unit ? `, in ${unit}` : ""}`}
                className="min-w-24 flex-1 sm:w-32 sm:flex-none">
                {({ id }) => (
                  <Input ref={inputRef} id={id} className="vh-tnum h-11 min-w-0 md:h-9"
                    inputMode={whole ? "numeric" : "decimal"}
                    aria-invalid={Boolean(error)}
                    aria-describedby={error || legacy ? `${nameId}-help` : undefined}
                    value={line.amountText ?? formatMilli(line.qtyMilli)}
                    trailing={unit && <span className="pointer-events-none text-xs text-ink-2">{unit}</span>}
                    onChange={event => onChange(changeSupplyAmount(line, event.currentTarget.value))} />
                )}
              </Field>
              <Checkbox checked={line.isRequired} label="Required" describedBy={nameId}
                onCheckedChange={value => onChange({ ...line, isRequired: value === true })} />
            </>}
        <IconButton label={`Remove ${name}`} size="sm" icon={<Trash2 aria-hidden="true" />} onClick={remove} />
      </div>
      {error && <p id={`${nameId}-help`} className="w-full text-xs font-medium text-overdue" role="alert">{error}</p>}
      {legacy && !line.archived && <p id={`${nameId}-help`} className="w-full text-xs text-ink-2">
        Saved fraction. Use a whole number when changing this line.
      </p>}
    </li>
  );
}

export function SupplyAmounts({ parts, materials, onChange, limit }: {
  parts: readonly SupplyOption[];
  materials: readonly SupplyLine[];
  onChange: (lines: SupplyLine[]) => void;
  limit: 40 | 50;
}) {
  const selected = new Set(materials.map(line => line.partId));
  const byId = new Map(parts.map(part => [part.value, part]));
  const choices = parts.filter(part => !selected.has(part.value));
  const pendingFocus = useRef<string | null>(null);

  function add(partId: string) {
    const part = byId.get(partId);
    if (!part || selected.has(partId) || materials.length >= limit) return;
    const { unit, isKit, trackingMode } = part;
    pendingFocus.current = partId;
    onChange([...materials, {
      partId, partName: part.label, qtyMilli: 1000, isRequired: true, expectedUnit: { unit, isKit, trackingMode },
    }]);
  }

  return (
    <div className="min-w-0 space-y-2">
      {materials.length > 0 && (
        <ul aria-label="Selected supplies">
          {materials.map((line, index) => (
            <AmountRow key={line.partId} line={line} part={byId.get(line.partId)}
              inputRef={input => {
                // Choosing the last available item removes the picker itself.
                if (!input || pendingFocus.current !== line.partId) return;
                pendingFocus.current = null;
                input.focus();
                input.select();
              }}
              onChange={next => onChange(materials.map((row, i) => i === index ? next : row))}
              remove={() => onChange(materials.filter((_, i) => i !== index))} />
          ))}
        </ul>
      )}
      {materials.some(line => !line.isRequired) && (
        <p className="text-xs leading-5 text-ink-2">Optional supplies start at zero when recording work.</p>
      )}
      {materials.length >= limit ? <p role="status" className="text-sm text-ink-2">Limit of {limit} supplies reached.</p>
        : choices.length ? (
          <Field hideLabel label="Part">
            {({ id }) => (
              <Select id={id} value="" placeholder="Choose a supply to add" options={choices} onValueChange={add} />
            )}
          </Field>
        ) : <p role="status" className="text-sm text-ink-3">
          {parts.length ? "All available supplies added." : "No active supplies in the catalog."}
        </p>}
    </div>
  );
}
