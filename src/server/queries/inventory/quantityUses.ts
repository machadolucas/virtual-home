import "server-only";
import { sql } from "drizzle-orm";
import type { Db } from "@/db/client";

export interface QuantityUses {
  unit: string[];
  discrete: string[];
}

/**
 * These amounts take their unit from the supply, even on an old procedure version
 * or a completion with no stock debit. A possible fit carries no quantity.
 * Read the same evidence for the editor and again in the update transaction.
 */
export function quantityUses(tx: Db, partId: string) {
  // MAX returns null for no recorded amount, zero for whole amounts only and
  // a nonzero remainder if any line contains a fraction. Keep the existing
  // stricter rule for stock history. A condition rule implies one unit.
  const row = tx.get<{
    history: number;
    shopping: number | null;
    equipment: number | null;
    plans: number | null;
    procedures: number | null;
    completions: number | null;
    rules: number;
    kits: number | null;
    suppliers: number | null;
    lots: number | null;
  }>(sql`
    SELECT
      EXISTS (SELECT 1 FROM stock_transaction WHERE part_id = ${partId}) AS history,
      (SELECT remaining_milli % 1000 FROM shopping_request WHERE part_id = ${partId}) AS shopping,
      (SELECT MAX(qty_milli % 1000) FROM asset_consumable WHERE part_id = ${partId}) AS equipment,
      (SELECT MAX(qty_milli % 1000) FROM plan_material WHERE part_id = ${partId}) AS plans,
      (SELECT MAX(qty_milli % 1000) FROM procedure_material WHERE part_id = ${partId}) AS procedures,
      (SELECT MAX(COALESCE(expected_qty_milli, 0) % 1000 OR actual_qty_milli % 1000 OR shortfall_milli % 1000)
        FROM completion_material WHERE part_id = ${partId}) AS completions,
      EXISTS (SELECT 1 FROM condition_rule WHERE default_part_id = ${partId}) AS rules,
      (SELECT MAX(qty_milli % 1000) FROM kit_component WHERE component_part_id = ${partId}) AS kits,
      (SELECT MAX(pack_qty_milli % 1000) FROM part_supplier WHERE part_id = ${partId}) AS suppliers,
      (SELECT MAX(initial_qty_milli % 1000) FROM part_lot WHERE part_id = ${partId}) AS lots
  `)!;

  const uses: QuantityUses = { unit: [], discrete: [] };
  function add(label: string, remainder: number | null) {
    if (remainder === null) return;
    uses.unit.push(label);
    if (remainder) uses.discrete.push(label);
  }
  if (row.history) add("stock history", 1);
  add("a one-time shopping request", row.shopping);
  add("equipment", row.equipment);
  add("maintenance plans", row.plans);
  add("procedure versions", row.procedures);
  add("completed work", row.completions);
  if (row.rules) add("condition rules", 0);
  add("kit contents", row.kits);
  add("supplier packs", row.suppliers);
  add("lot sizes", row.lots);
  return {
    ...uses,
    hasHistory: Boolean(row.history),
    hasRequest: row.shopping !== null,
    fractionalRequest: Boolean(row.shopping),
  };
}
