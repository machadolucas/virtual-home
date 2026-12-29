import "server-only";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { equipmentDirectoryLocationId } from "@/db/equipmentLocation";
import { asset, assetConsumable, location, part, type ConsumableRole } from "@/db/schema";
import { equipmentPlaceFields, equipmentPlaceHint, equipmentPlaceParent } from "../assets/equipmentChoices";

export interface EquipmentUsage {
  id: string;
  assetId: string;
  name: string;
  role: ConsumableRole;
  qtyMilli: number;
  status: "installed" | "planned";
  locationName: string | null;
}

/** One read for the whole shelf. Replacements can retain the original unit's historical lines. */
export function supplyUsage(tx: Db, partIds: readonly string[]): Map<string, EquipmentUsage[]> {
  const byPart = new Map<string, EquipmentUsage[]>();
  if (!partIds.length) return byPart;
  const rows = tx.select({
    id: assetConsumable.id, partId: assetConsumable.partId, assetId: asset.id, name: asset.name,
    role: assetConsumable.role, qtyMilli: assetConsumable.qtyMilli, status: asset.status,
    ...equipmentPlaceFields,
  }).from(assetConsumable)
    .innerJoin(asset, eq(asset.id, assetConsumable.assetId))
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(and(inArray(assetConsumable.partId, partIds), isNull(asset.replacedByAssetId),
      inArray(asset.status, ["installed", "planned"])))
    .orderBy(asc(asset.status), asc(asset.name), asc(asset.id), asc(assetConsumable.role))
    .all();
  for (const row of rows) {
    const { id, partId, assetId, name, role, qtyMilli, status } = row;
    if (status !== "installed" && status !== "planned") continue;
    const lines = byPart.get(partId) ?? [];
    lines.push({ id, assetId, name, role, qtyMilli, status, locationName: equipmentPlaceHint(row) });
    byPart.set(partId, lines);
  }
  return byPart;
}

/** Reuse the equipment editor from a fit record. Load all current lines in one read,
 * including archived supplies that must survive adding another item. */
export function suppliesPerUnit(tx: Db, ids: readonly string[]) {
  const rows = ids.length ? tx.select({
    assetId: assetConsumable.assetId, partId: part.id, partName: part.name,
    role: assetConsumable.role, qtyMilli: assetConsumable.qtyMilli, notes: assetConsumable.notes,
    unit: part.unit, isKit: part.isKit,
  }).from(assetConsumable)
    .innerJoin(part, eq(part.id, assetConsumable.partId))
    .where(inArray(assetConsumable.assetId, ids))
    .orderBy(asc(assetConsumable.role), asc(part.name), asc(part.id)).all() : [];
  return Map.groupBy(rows, row => row.assetId);
}
