import "server-only";
import { createHash } from "node:crypto";
import { and, asc, count, eq, gt, inArray, isNull, ne, notInArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, location, system, systemAsset } from "@/db/schema";
import { houseSymbolGroups, matchesSymbol } from "@/features/assets/houseSymbols";
import type { PlacementSymbol } from "@/house/model/placementSymbols";
import { equipmentDirectoryLocationId, equipmentHouseSymbols } from "@/server/queries/equipmentHouse";
import { equipmentPlaceFields, equipmentPlaceHint, equipmentPlaceParent } from "./equipmentChoices";
import { equipmentModels, equipmentProductLabel, type EquipmentModel } from "./haProduct";

export interface HouseGroupCandidate {
  id: string;
  name: string;
  locationPath: string | null;
  houseSymbol: PlacementSymbol;
  reference: string;
  reviewHash: string;
}

/** Reuse the directory's positioned, current physical markers. Never infer a group from a name or category. */
export function houseGroupCandidates(
  db: Db, ids?: string[], sharedModels?: ReadonlyMap<string, EquipmentModel>,
  sharedSymbols?: ReadonlyMap<string, PlacementSymbol>,
): HouseGroupCandidate[] {
  const symbols = sharedSymbols && !ids ? sharedSymbols : equipmentHouseSymbols(db, ids);
  const grouped = [...symbols].filter(([, symbol]) => houseSymbolGroups.some(group => matchesSymbol(group.value, symbol)));
  if (!grouped.length) return [];
  const assigned = db.select({ id: systemAsset.assetId }).from(systemAsset)
    .innerJoin(system, eq(system.id, systemAsset.systemId)).where(eq(system.status, "active"));
  // Count across current equipment so the reference stays the same when saving a subset.
  const repeated = db.select({ name: asset.name }).from(asset)
    .where(and(isNull(asset.replacedByAssetId), inArray(asset.status, ["installed", "planned"])))
    .groupBy(asset.name).having(gt(count(), 1)).as("repeated");
  const rows = db.select({
    id: asset.id, name: asset.name, status: asset.status, version: asset.updatedAtMs,
    repeatedName: repeated.name, placeId: location.id, ...equipmentPlaceFields,
  }).from(asset)
    .leftJoin(repeated, eq(repeated.name, asset.name))
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(and(inArray(asset.id, grouped.map(([id]) => id)), ne(asset.category, "software"), notInArray(asset.id, assigned)))
    .orderBy(asc(asset.name), asc(location.name), asc(asset.id)).all();
  if (!rows.length) return [];
  const models = sharedModels ?? equipmentModels(db, rows.map(row => row.id));
  return rows.map(row => {
    const { id, name, status, version, placeId, assignedLocationId } = row;
    const houseSymbol = symbols.get(id)!;
    const locationPath = equipmentPlaceHint(row);
    const model = models.get(id);
    const product = equipmentProductLabel(model);
    const reference = [status === "planned" && "Planned", product, row.repeatedName && `Ref …${id.slice(-8)}`]
      .filter(Boolean).join(" · ");
    const reviewHash = createHash("sha256").update(JSON.stringify([
      id, name, status, version, placeId, assignedLocationId, locationPath, houseSymbol,
      model?.manufacturer, model?.modelName, model?.modelCode, model?.productCode,
    ])).digest("hex");
    return { id, name, locationPath, houseSymbol, reference, reviewHash };
  });
}
