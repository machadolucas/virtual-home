/**
 * Filtering and searching the supplies list — pure, so the server component can apply it to rows
 * it already loaded and the tests can assert on it without a database.
 *
 * The filter set is deliberately small and each one answers a question somebody actually asks:
 * "what should I buy?", "what is about to go off?", "which boxes are still sealed?", "show me
 * everything".
 */
import { normaliseSearchText, searchTerms } from "@/features/search/terms";
import type { SupplyFilter } from "./labels";

export { normaliseSearchText as normaliseQuery } from "@/features/search/terms";

/** The shape the list needs. A superset lives in `@/server/queries/inventory/list`. */
export interface FilterableSupply {
  partId: string;
  name: string;
  spec: string | null;
  manufacturer: string | null;
  productCode: string | null;
  ean?: string | null;
  storagePlaceName: string | null;
  compatibleAssetNames: readonly string[];
  usedByAssetNames: readonly string[];
  /** Equipment roles and place hints on the current usage lines. */
  usageTerms: readonly string[];
  equipmentClues?: readonly SupplyEquipmentClue[];
  lots: readonly SupplyLotClue[];
  isKit: boolean;
  suggest: boolean;
  onHandMilli: number;
  /** Earliest lot expiry, `YYYY-MM-DD`, or null when nothing expires. */
  earliestExpiry: string | null;
}

/**
 * Days ahead that counts as "expiring". Fixed rather than configurable: a household does not need
 * a knob for this, and `household_setting` already carries more tunables than anyone changes.
 */
export const EXPIRY_HORIZON_DAYS = 60;

export interface SupplyLotClue { id: string; label: string }
export interface SupplyEquipmentClue { text: string; reason: string }

export function supplyLotHref(partId: string, lotId: string | null) {
  return lotId ? `/supplies/${partId}?lot=${encodeURIComponent(lotId)}` as const : `/supplies/${partId}` as const;
}

/** Match one unit or fit, never a room from one unit combined with a role from another.
 * A matching batch wins over the same code on equipment. */
export function supplyMatcher(query: string) {
  const terms = searchTerms(query);
  const wanted = normaliseSearchText(query);
  const raw = query.trim();
  const literal = raw.toLowerCase();
  return (
    fields: readonly (string | null | undefined)[],
    lots: readonly SupplyLotClue[],
    equipment: readonly SupplyEquipmentClue[],
  ) => {
    if (!terms.length) return { lot: null, reason: null };
    const codes = lots.map(lot => ({ lot, code: normaliseSearchText(lot.label) }));
    // Two distinct labels can be identical after accent folding.
    const exact = lots.find(lot => lot.label === raw)
      ?? lots.find(lot => lot.label.toLowerCase() === literal)
      ?? codes.find(entry => entry.code === wanted)?.lot;
    if (exact) return { lot: exact, reason: null };
    const description = normaliseSearchText(fields.join(" "));
    const missing = terms.filter(term => !description.includes(term));
    if (!missing.length) return { lot: null, reason: null };
    codes.sort(({ lot: a }, { lot: b }) => a.label.length - b.label.length
      || Number(literal.includes(b.label.toLowerCase())) - Number(literal.includes(a.label.toLowerCase()))
      || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    const batch = codes.find(({ code }) => missing.every(term => code.includes(term)));
    if (batch) return { lot: batch.lot, reason: null };
    if (!equipment.length) return null;
    const clues = equipment.map(clue => ({ text: normaliseSearchText(clue.text), reason: clue.reason }));
    const explaining = (words: string[]) => clues.find(clue => words.every(word => clue.text.includes(word)));
    const clue = explaining(missing);
    if (clue) return { lot: null, reason: clue.reason };
    // Mix a unit with one lot only after ruling out a complete match on either.
    for (const { lot, code } of codes) {
      const rest = missing.filter(term => !code.includes(term));
      if (rest.length === missing.length) continue;
      const mixed = explaining(rest);
      if (mixed) return { lot, reason: mixed.reason };
    }
    return null;
  };
}

export function supplyQueryMatch(row: FilterableSupply, query: string): { lot: SupplyLotClue | null; reason?: string } | null {
  const fields = [row.name, row.spec, row.manufacturer, row.productCode, row.ean, row.storagePlaceName];
  if (!row.equipmentClues) fields.push(...row.compatibleAssetNames, ...row.usedByAssetNames, ...row.usageTerms);
  const match = supplyMatcher(query)(fields, row.lots, row.equipmentClues ?? []);
  return match && { lot: match.lot, ...(match.reason ? { reason: match.reason } : {}) };
}

export function matchesQuery(row: FilterableSupply, query: string): boolean {
  return supplyQueryMatch(row, query) !== null;
}

/**
 * `expiresOn` is a LocalDate and `today` is a LocalDate, so this is a string comparison — no
 * timezone arithmetic, no off-by-one at midnight.
 */
export function isExpiringSoon(
  earliestExpiry: string | null,
  today: string,
  horizonEnd: string,
): boolean {
  if (earliestExpiry === null) return false;
  // Already past its date counts as expiring: it is exactly the row you want to see.
  return earliestExpiry <= horizonEnd;
}

export interface ApplyFilterOptions {
  filter: SupplyFilter;
  query: string;
  today: string;
  /** `addDaysLocal(today, EXPIRY_HORIZON_DAYS)`; passed in so this module stays free of time code. */
  expiryHorizonEnd: string;
}

export function applySupplyFilter<T extends FilterableSupply>(
  rows: readonly T[],
  options: ApplyFilterOptions,
): (T & { matchedLot: SupplyLotClue | null; matchReason: string | null })[] {
  const { filter, query, today, expiryHorizonEnd } = options;
  return rows.filter((row) => {
    switch (filter) {
      case "low":
        return row.suggest;
      case "expiring":
        return isExpiringSoon(row.earliestExpiry, today, expiryHorizonEnd);
      case "kits":
        return row.isKit;
      case "all":
        return true;
    }
  }).flatMap(row => {
    const match = supplyQueryMatch(row, query);
    return match ? [{ ...row, matchedLot: match.lot, matchReason: match.reason ?? null }] : [];
  });
}

/** Counts for the filter chips, computed once over the unfiltered rows. */
export function filterCounts<T extends FilterableSupply>(
  rows: readonly T[],
  today: string,
  expiryHorizonEnd: string,
): Record<SupplyFilter, number> {
  return {
    low: rows.filter((row) => row.suggest).length,
    expiring: rows.filter((row) => isExpiringSoon(row.earliestExpiry, today, expiryHorizonEnd))
      .length,
    kits: rows.filter((row) => row.isKit).length,
    all: rows.length,
  };
}
