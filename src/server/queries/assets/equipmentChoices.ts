import "server-only";
import { asc, eq, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { equipmentDirectoryLocationId } from "@/db/equipmentLocation";
import { asset, location } from "@/db/schema";

export const equipmentPlaceParent = alias(location, "equipmentPlaceParent");
export const equipmentPlaceFields = {
  assignedLocationId: asset.locationId,
  locationName: location.name,
  locationKind: location.kind,
  parentName: equipmentPlaceParent.name,
};

/** Match the equipment directory. An outdoor marker can also be stamped to a floor. */
export function equipmentPlaceHint(row: {
  assignedLocationId: string | null;
  locationName: string | null;
  locationKind: string | null;
  parentName: string | null;
}): string | null {
  if (row.locationName === null) return null;
  if (row.assignedLocationId === null && row.locationKind === "floor") {
    return `Map level only · ${row.locationName}`;
  }
  const path = [row.parentName, row.locationName].filter(Boolean).join(" · ");
  return row.assignedLocationId === null ? `Room from House · ${path}` : path;
}

/** Parent and compatibility pickers include every unreplaced unit, even historical records. */
export function listEquipmentChoices(tx: Db) {
  return tx
    .select({
      id: asset.id,
      name: asset.name,
      category: asset.category,
      status: asset.status,
      updatedAtMs: asset.updatedAtMs,
      manufacturer: asset.manufacturer,
      modelName: asset.modelName,
      replacesAssetId: asset.replacesAssetId,
      ...equipmentPlaceFields,
    })
    .from(asset)
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(isNull(asset.replacedByAssetId))
    .orderBy(asc(asset.name), asc(asset.id))
    .all()
    .map(row => ({
      id: row.id,
      name: row.name,
      category: row.category,
      status: row.status,
      updatedAtMs: row.updatedAtMs,
      manufacturer: row.manufacturer,
      modelName: row.modelName,
      hasAssignedLocation: row.assignedLocationId !== null,
      replacesAssetId: row.replacesAssetId,
      locationName: equipmentPlaceHint(row),
    }));
}

export function eligibleSpares(choices: ReturnType<typeof listEquipmentChoices>, excludeAssetId: string) {
  return choices
    .filter(row => row.id !== excludeAssetId && row.replacesAssetId === null &&
      (row.status === "planned" || row.status === "installed"));
}

export function spareOptions(choices: ReturnType<typeof listEquipmentChoices>, excludeAssetId: string) {
  return eligibleSpares(choices, excludeAssetId).map(({ id, name, category, locationName }) => ({ id, name, category, locationName }));
}
