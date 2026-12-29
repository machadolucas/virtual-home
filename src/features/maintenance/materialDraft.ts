import type { AuthoredMaterial } from "@/server/queries/maintenance/task";
import type { SupplyLine } from "./SupplyAmounts";

/** Snapshot exactly what was shown before an edit. A catalog refresh should
 * never silently reinterpret a quantity or turn a retired part into a new one. */
export function savedSupplyLine(line: AuthoredMaterial): SupplyLine {
  return {
    partId: line.partId,
    partName: line.partName,
    notes: line.notes,
    archived: line.archived,
    qtyMilli: line.expectedQtyMilli,
    savedQtyMilli: line.expectedQtyMilli,
    isRequired: line.isRequired,
    savedRequired: line.isRequired,
    expectedUnit: { unit: line.unit, isKit: line.isKit, trackingMode: line.trackingMode },
  };
}

export function supplyAmounts(lines: readonly SupplyLine[]) {
  return lines.map(({ partId, qtyMilli, isRequired, notes }) => ({ partId, qtyMilli, isRequired, notes }));
}

export function supplyUnits(lines: readonly SupplyLine[]) {
  return lines.flatMap(({ partId, expectedUnit, archived }) =>
    expectedUnit ? [{ partId, ...expectedUnit, ...(archived && { archived: true }) }] : []);
}
