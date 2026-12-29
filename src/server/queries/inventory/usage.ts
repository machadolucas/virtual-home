import "server-only";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { equipmentDirectoryLocationId } from "@/db/equipmentLocation";
import { asset, assetConsumable, location, part, partCompatibility, type ConsumableRole } from "@/db/schema";
import { ASSET_STATUS_LABEL, CONSUMABLE_ROLE_LABEL } from "@/features/assets/labels";
import type { SupplyEquipmentClue } from "@/features/inventory/filter";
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

const productFields = {
  manufacturer: asset.manufacturer, modelName: asset.modelName, productCode: asset.productCode,
};

/** Replacements can retain the original unit's historical lines. */
function usageRows(tx: Db, partIds?: readonly string[]) {
  return tx.select({
    id: assetConsumable.id, partId: assetConsumable.partId, assetId: asset.id, name: asset.name,
    role: assetConsumable.role, qtyMilli: assetConsumable.qtyMilli, status: asset.status,
    ...equipmentPlaceFields, ...productFields,
  }).from(assetConsumable)
    .innerJoin(asset, eq(asset.id, assetConsumable.assetId))
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(and(partIds && inArray(assetConsumable.partId, partIds), isNull(asset.replacedByAssetId),
      inArray(asset.status, ["installed", "planned"])))
    .orderBy(asc(asset.status), asc(asset.name), asc(asset.id), asc(assetConsumable.role))
    .all();
}

export function supplyUsage(tx: Db, partIds: readonly string[]): Map<string, EquipmentUsage[]> {
  const byPart = new Map<string, EquipmentUsage[]>();
  if (!partIds.length) return byPart;
  for (const row of usageRows(tx, partIds)) {
    const { id, partId, assetId, name, role, qtyMilli, status } = row;
    if (status !== "installed" && status !== "planned") continue;
    const lines = byPart.get(partId) ?? [];
    lines.push({ id, assetId, name, role, qtyMilli, status, locationName: equipmentPlaceHint(row) });
    byPart.set(partId, lines);
  }
  return byPart;
}

interface SupplyEquipment {
  usedBy: Map<string, string>;
  planned: Map<string, string>;
  compatible: string[];
  clues: SupplyEquipmentClue[];
  usageTerms: Set<string>;
}

/** Two reads for the directory or the header. Search amount records first. A fit alone
 * never implies usage, even if a different unit shares the same name or model. */
export function supplyEquipment(tx: Db, partIds?: readonly string[]) {
  const byPart = new Map<string, SupplyEquipment>();
  function forPart(id: string): SupplyEquipment {
    let group = byPart.get(id);
    if (!group) {
      group = { usedBy: new Map(), planned: new Map(), compatible: [], clues: [], usageTerms: new Set() };
      byPart.set(id, group);
    }
    return group;
  }
  const usage = Map.groupBy(usageRows(tx, partIds), row => row.partId);
  for (const [partId, rows] of usage) {
    const group = forPart(partId);
    for (const lines of Map.groupBy(rows, row => row.assetId).values()) {
      const row = lines[0]!;
      const place = equipmentPlaceHint(row);
      (row.status === "planned" ? group.planned : group.usedBy).set(row.assetId, row.name);
      for (const line of lines) group.usageTerms.add(line.role);
      if (place) group.usageTerms.add(place);
      const product = [row.manufacturer, row.modelName, row.productCode].filter(Boolean).join(" ");
      const label = row.status === "planned" ? "Planned for" : "Used by";
      const roles = lines.map(line => CONSUMABLE_ROLE_LABEL[line.role]);
      // Prefer the precise role, then allow multiple roles recorded on this same unit.
      if (roles.length > 1) roles.push(roles.join(" + "));
      for (const role of roles) {
        group.clues.push({
          text: [row.name, role, place, product].join(" "),
          reason: [`${label} ${row.name}`, role, place, product].filter(Boolean).join(" · "),
        });
      }
    }
  }

  const fits = tx.select({
    partId: partCompatibility.partId, assetId: partCompatibility.assetId, name: asset.name,
    status: asset.status, replacedByAssetId: asset.replacedByAssetId,
    fitModel: partCompatibility.assetModelName, fitManufacturer: partCompatibility.manufacturer,
    confidence: partCompatibility.confidence, ...productFields, ...equipmentPlaceFields,
  }).from(partCompatibility)
    .leftJoin(asset, eq(asset.id, partCompatibility.assetId))
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(partIds && inArray(partCompatibility.partId, partIds))
    .orderBy(asc(asset.name), asc(partCompatibility.assetModelName), asc(partCompatibility.id))
    .all();
  for (const row of fits) {
    const group = forPart(row.partId);
    if (row.assetId !== null && (group.usedBy.has(row.assetId) || group.planned.has(row.assetId))) continue;
    const name = row.name ?? row.fitModel;
    if (!name) continue;
    group.compatible.push(name);
    const place = equipmentPlaceHint(row);
    const product = row.assetId === null ? row.fitManufacturer
      : [row.manufacturer, row.modelName, row.productCode].filter(Boolean).join(" ");
    const status = row.replacedByAssetId ? "Replaced"
      : row.status && row.status !== "installed" ? ASSET_STATUS_LABEL[row.status] : null;
    const confidence = { confirmed: "Confirmed", likely: "Likely", unverified: "Unverified" }[row.confidence];
    group.clues.push({
      text: [name, place, product].join(" "),
      reason: ["Fit record", confidence, name, status, place, product].filter(Boolean).join(" · "),
    });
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
