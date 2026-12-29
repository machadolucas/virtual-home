import "server-only";
import { createHash } from "node:crypto";
import { and, asc, count, eq, gt, inArray, isNull, ne, notInArray } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, location, system, systemAsset } from "@/db/schema";
import { systemSymbolGroups, matchesSymbol } from "@/features/assets/houseSymbols";
import type { PlacementSymbol } from "@/house/model/placementSymbols";
import { equipmentDirectoryLocationId, equipmentHouseSymbols } from "@/server/queries/equipmentHouse";
import { equipmentPlaceFields, equipmentPlaceHint, equipmentPlaceParent } from "./equipmentChoices";
import { equipmentModels, equipmentProductLabel, type EquipmentModel } from "./haProduct";

export interface HouseGroupCandidate {
  id: string;
  name: string;
  status: "installed" | "planned";
  locationPath: string | null;
  houseSymbol: PlacementSymbol;
  reference: string;
  reviewHash: string;
}

/** Each saved symbol belongs to at most one Systems group. The directory's combined
 * heating and ventilation filter is deliberately split here. */
function houseGroupScope(db: Db, symbols: ReadonlyMap<string, PlacementSymbol>) {
  const groups = new Map<string, string>();
  for (const [id, symbol] of symbols) {
    const group = systemSymbolGroups.find(({ value }) => matchesSymbol(value, symbol));
    if (group) groups.set(id, group.value);
  }
  if (!groups.size) return null;
  const assigned = db.select({ id: systemAsset.assetId }).from(systemAsset)
    .innerJoin(system, eq(system.id, systemAsset.systemId)).where(eq(system.status, "active"));
  const eligible = and(inArray(asset.id, [...groups.keys()]), ne(asset.category, "software"), notInArray(asset.id, assigned));
  return { groups, eligible };
}

export interface HomeSystemExample {
  value: string;
  count: number;
}

/** Today only needs a count. Keep product, room and review data on the Systems page. */
export function homeSystemExample(db: Db): HomeSystemExample | null {
  const scope = houseGroupScope(db, equipmentHouseSymbols(db));
  if (!scope || scope.groups.size < 2) return null;
  const counts = new Map<string, number>();
  for (const { id } of db.select({ id: asset.id }).from(asset).where(scope.eligible).all()) {
    const group = scope.groups.get(id)!;
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  // Match the stable sort in Systems, including its order for equal counts.
  let largest: HomeSystemExample | null = null;
  for (const { value } of systemSymbolGroups) {
    const size = counts.get(value) ?? 0;
    if (size > (largest?.count ?? 1)) largest = { value, count: size };
  }
  return largest;
}

/** Reuse the directory's positioned, current physical markers. Never infer a group from a name or category. */
export function houseGroupCandidates(
  db: Db, ids?: string[], sharedModels?: ReadonlyMap<string, EquipmentModel>,
  sharedSymbols?: ReadonlyMap<string, PlacementSymbol>,
): HouseGroupCandidate[] {
  const symbols = sharedSymbols && !ids ? sharedSymbols : equipmentHouseSymbols(db, ids);
  const scope = houseGroupScope(db, symbols);
  if (!scope) return [];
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
    .where(scope.eligible)
    .orderBy(asc(asset.name), asc(location.name), asc(asset.id)).all();
  if (!rows.length) return [];
  const models = sharedModels ?? equipmentModels(db, rows.map(row => row.id));
  return rows.flatMap<HouseGroupCandidate>(row => {
    const { id, name, status, version, placeId, assignedLocationId } = row;
    if (status !== "installed" && status !== "planned") return [];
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
    return [{ id, name, status, locationPath, houseSymbol, reference, reviewHash }];
  });
}
