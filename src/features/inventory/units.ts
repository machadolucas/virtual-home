/**
 * Unit-aware quantity formatting for the supplies screens.
 *
 * Quantities are integer thousandths everywhere (AGENTS.md rule 5): 2 pcs = 2000, 0.75 l = 750.
 * This module is the one place that turns a `*_milli` integer into something a human reads, and it
 * is pure and React-free so the tests, the exports and the server actions can all use it.
 *
 * Two deliberate choices:
 *  - `pcs` never grows a decimal tail. A discrete part moves in whole units, so `2000` is `"2 pcs"`
 *    and never `"2.000 pcs"`. A non-whole `pcs` value is a data problem and is shown as such
 *    (`"2.5 pcs"`) rather than silently rounded.
 *  - A kit counts in kits, because that is what is on the shelf — `"1 kit"`, `"2 kits"`. This
 *    mirrors `reorderSuggestions`' own wording so the list and the detail page agree.
 */
import { parseCents } from "@/features/projects/labels";
import type { PartTrackingMode, PartUnit } from "@/db/schema";

/** Millis per whole unit. The ledger's contract, not a display choice. */
export const MILLI = 1000;

/** Render the recorded thousandths, including amounts smaller than one gram or millilitre.
 * Working with integer digits also preserves the last digit near Number.MAX_SAFE_INTEGER.
 */
export function formatMilli(qtyMilli: number): string {
  const magnitude = Math.abs(qtyMilli);
  const remainder = magnitude % MILLI;
  const whole = (magnitude - remainder) / MILLI;
  const fraction = remainder ? `.${String(remainder).padStart(3, "0").replace(/0+$/, "")}` : "";
  return `${qtyMilli < 0 ? "-" : ""}${whole}${fraction}`;
}

/**
 * The full label: `"2 pcs"`, `"0.75 l"`, `"1 kit"`, `"3 kits"`.
 *
 * `isKit` overrides the unit, because a kit's `unit` is `pcs` and "2 pcs" of a filter box tells a
 * reader less than "2 kits".
 */
export function formatQuantity(qtyMilli: number, unit: PartUnit, isKit = false): string {
  const number = formatMilli(qtyMilli);
  if (!isKit) return `${number} ${unit}`;
  return Math.abs(qtyMilli) === MILLI ? `${number} kit` : `${number} kits`;
}

/** Signed, for ledger rows: `"+2 pcs"` / `"−1 pcs"` (a real minus sign, not a hyphen). */
export function formatSignedQuantity(qtyMilli: number, unit: PartUnit, isKit = false): string {
  const body = formatQuantity(Math.abs(qtyMilli), unit, isKit);
  return qtyMilli < 0 ? `−${body}` : `+${body}`;
}

/**
 * Parse a human-typed amount into safe integer thousandths. `null` covers empty or invalid input.
 * Callers handling optional fields distinguish the two before saving.
 *
 * A Finnish keyboard produces a decimal comma. Pasted quantities can also separate groups of
 * three digits with regular, nonbreaking or narrow nonbreaking spaces.
 */
export function parseQuantityToMilli(raw: string): number | null {
  const trimmed = raw.trim();
  const plain = /^-?(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(trimmed);
  const grouped = /^-?[1-9]\d{0,2}([ \u00a0\u202f])\d{3}(?:\1\d{3})*(?:[.,]\d+)?$/.test(trimmed);
  if (!plain && !grouped) return null;
  const normalized = trimmed.replace(/[ \u00a0\u202f]/g, "").replace(",", ".");
  const [whole, fraction = ""] = normalized.split(".");
  if (/[1-9]/.test(fraction.slice(3))) return null;
  const milli = Number(`${whole}${fraction.slice(0, 3).padEnd(3, "0")}`);
  return Number.isSafeInteger(milli) ? milli : null;
}

/** True when the value is a whole number of units — the invariant for a `discrete` part. */
export function isWholeUnit(qtyMilli: number): boolean {
  return Number.isInteger(qtyMilli) && qtyMilli % MILLI === 0;
}

/**
 * What to show as the on-hand figure, and how alarmed to look about it.
 *
 * `negative` is its own state on purpose: the ledger allows a negative balance because that is how
 * a noticed discrepancy is recorded honestly (§1.8), and the UI must offer a reconcile rather than
 * clamp the number to zero.
 */
export type StockTone = "negative" | "empty" | "low" | "ok";

export interface StockDisplay {
  label: string;
  tone: StockTone;
}

export function stockDisplay(
  onHandMilli: number,
  unit: PartUnit,
  isKit: boolean,
  thresholdMilli: number | null,
): StockDisplay {
  const label = formatQuantity(onHandMilli, unit, isKit);
  if (onHandMilli < 0) return { label, tone: "negative" };
  if (onHandMilli === 0) return { label, tone: "empty" };
  if (thresholdMilli !== null && onHandMilli < thresholdMilli) return { label, tone: "low" };
  return { label, tone: "ok" };
}

/** Human label for a tracking mode, used in the part form and the detail header. */
export const TRACKING_MODE_LABEL = {
  discrete: "Counted in whole units",
  measured: "Measured amount",
  estimated: "Estimated remaining",
} as const;

/** One-line explanation of each tracking mode, shown as field help. */
export const TRACKING_MODE_HELP = {
  discrete: "Moves in whole units only — you have 2 filters, never 2.4.",
  measured: "A real measured amount: 0.75 l of oil, 1.2 kg of salt.",
  estimated:
    "No scale involved: you set a percentage on the open container and the ledger records the implied change.",
} as const;

/** What a typed price field currently holds. `cents` is `null` for an empty *or* unreadable box. */
export interface PriceReading {
  cents: number | null;
  /** A sentence for the field's `error`, or `null` when there is nothing to complain about. */
  error: string | null;
}

/**
 * Read a price the way a person types it: `"12,90"`, `"1 234,50"`, `"1,234.50 €"`.
 *
 * The parsing itself is `parseCents` (integer arithmetic on the digit strings — never
 * `Math.round(value * 100)`, which turns `"1 234,50"` into a euro and a half). This wrapper adds
 * the part a form needs on top of it: telling "left empty", which is a legitimate `null`, apart
 * from "not a price", which must be said out loud rather than silently dropped.
 *
 * It lives here rather than beside each form because the supplies, equipment and settings screens
 * all read prices and this module is the shared home that slice already has for money and
 * quantity arithmetic.
 */
export function readPrice(raw: string): PriceReading {
  if (raw.trim() === "") return { cents: null, error: null };
  const cents = parseCents(raw);
  if (cents === null) {
    return { cents: null, error: "That is not an amount. Try something like 12,90." };
  }
  if (cents < 0) return { cents: null, error: "A price cannot be negative." };
  return { cents, error: null };
}

/**
 * One row of a "what is in this box" list, read back.
 *
 * The lists that use it (kit contents, what a unit consumes) are saved as a whole: the server
 * replaces the stored set with what it receives. So a row that cannot be read must stop the save,
 * not be filtered out of it — dropping it is a silent deletion, reported with a success toast.
 */
export interface RowQuantity {
  qtyMilli: number | null;
  /** A sentence for the field's `error`, or `null` when the row is usable. */
  error: string | null;
}

export function readRowQuantity(raw: string): RowQuantity {
  if (raw.trim() === "") return { qtyMilli: null, error: "Say how many." };
  const qtyMilli = parseQuantityToMilli(raw);
  if (qtyMilli === null) return { qtyMilli: null, error: "That is not an amount." };
  if (qtyMilli <= 0) return { qtyMilli: null, error: "Must be more than zero." };
  return { qtyMilli, error: null };
}

/** Empty optional fields clear the value. Invalid entries stay in the editor. */
export function readOptionalQuantity(raw: string, minimum: "nonnegative" | "positive" = "nonnegative"): RowQuantity {
  if (raw === "") return { qtyMilli: null, error: null };
  const qtyMilli = parseQuantityToMilli(raw);
  if (qtyMilli === null) return { qtyMilli: null, error: "Enter a valid quantity with up to three decimal places." };
  if (minimum === "positive" && qtyMilli <= 0) return { qtyMilli: null, error: "Must be more than zero." };
  if (qtyMilli < 0) return { qtyMilli: null, error: "Must be zero or more." };
  return { qtyMilli, error: null };
}

/** Keep an unchanged legacy value during an unrelated edit. A new or changed
 * reorder amount must also work in the stock receipt form. */
export function readRestockQuantity(
  raw: string, trackingMode: PartTrackingMode, previous?: string, minimum: "nonnegative" | "positive" = "nonnegative",
): RowQuantity {
  const parsed = readOptionalQuantity(raw, minimum);
  if (trackingMode === "discrete" && parsed.qtyMilli !== null && !isWholeUnit(parsed.qtyMilli) &&
      (previous === undefined || parseQuantityToMilli(previous) !== parsed.qtyMilli)) {
    return { qtyMilli: null, error: "Enter a whole number for this item." };
  }
  return parsed;
}

/** An omitted lead time clears the estimate. A partial number should remain in the editor. */
export function readLeadTimeDays(raw: string): { days: number | null; error: string | null } {
  if (raw === "") return { days: null, error: null };
  const digits = raw.trim();
  const days = Number(digits);
  if (!/^\d+$/.test(digits) || days > 3650) {
    return { days: null, error: "Enter a whole number of days from 0 to 3650." };
  }
  return { days, error: null };
}
