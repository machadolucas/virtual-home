/**
 * Filtering and searching the supplies list — pure, so the server component can apply it to rows
 * it already loaded and the tests can assert on it without a database.
 *
 * The filter set is deliberately small and each one answers a question somebody actually asks:
 * "what should I buy?", "what is about to go off?", "which boxes are still sealed?", "show me
 * everything".
 */
import { matchesSearchTerms, normaliseSearchText, searchTerms } from "@/features/search/terms";
import type { SupplyFilter } from "./labels";

export { normaliseSearchText as normaliseQuery } from "@/features/search/terms";

/** The shape the list needs. A superset lives in `@/server/queries/inventory/list`. */
export interface FilterableSupply {
  partId: string;
  name: string;
  spec: string | null;
  manufacturer: string | null;
  productCode: string | null;
  storagePlaceName: string | null;
  compatibleAssetNames: readonly string[];
  usedByAssetNames: readonly string[];
  /** Equipment roles and place hints on the current usage lines. */
  usageTerms: readonly string[];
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

export function supplyLotHref(partId: string, lotId: string | null) {
  return lotId ? `/supplies/${partId}?lot=${encodeURIComponent(lotId)}` as const : `/supplies/${partId}` as const;
}

/** A matching lot explains the result. A normal supply match keeps its normal destination. */
export function supplyQueryMatch(row: FilterableSupply, query: string): { lot: SupplyLotClue | null } | null {
  const terms = searchTerms(query);
  if (!terms.length) return { lot: null };
  const wanted = normaliseSearchText(query);
  const exact = row.lots.find(lot => normaliseSearchText(lot.label) === wanted);
  if (exact) return { lot: exact };
  const description = normaliseSearchText([
    row.name, row.spec, row.manufacturer, row.productCode, row.storagePlaceName,
    ...row.compatibleAssetNames, ...row.usedByAssetNames, ...row.usageTerms,
  ].join(" "));
  const missing = terms.filter(term => !description.includes(term));
  if (!missing.length) return { lot: null };
  const candidates = row.lots.filter(lot => matchesSearchTerms(missing, [lot.label]));
  candidates.sort((a, b) => a.label.length - b.label.length || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  return candidates[0] ? { lot: candidates[0] } : null;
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
): (T & { matchedLot: SupplyLotClue | null })[] {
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
    return match ? [{ ...row, matchedLot: match.lot }] : [];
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
