import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { equipmentDirectoryLocationId } from "@/db/equipmentLocation";
import {
  asset, assetConsumable, assetHaLink, conditionRule, haEntity, location, maintenanceOccurrence, part,
  procedure, procedureMaterial,
  type ConsumableRole, type PartUnit,
} from "@/db/schema";
import { productIdentifier } from "@/domain/productKey";
import { SYMBOL_LABEL } from "@/house/model/placementSymbols";
import { conflict } from "@/server/api/handler";
import { equipmentHouseSymbols } from "../equipmentHouse";
import { equipmentPlaceFields, equipmentPlaceHint, equipmentPlaceParent } from "./equipmentChoices";
import { equipmentModels, type EquipmentModel } from "./haProduct";

const id = z.string().min(1).max(240);
export const supplyMatchesInput = z.strictObject({ accountId: id, sourceAssetId: id, consumableId: id });
export const saveSupplyMatchesInput = supplyMatchesInput.extend({
  requestId: z.string().min(8).max(200),
  targets: z.array(z.strictObject({ assetId: id, reviewHash: z.string().regex(/^[a-f0-9]{64}$/) }))
    .min(1).max(200).refine(rows => new Set(rows.map(row => row.assetId)).size === rows.length),
});
export type SaveSupplyMatchesInput = z.infer<typeof saveSupplyMatchesInput>;
export type SupplyMatchReview = {
  sourceName: string;
  product: string;
  partId: string;
  partName: string;
  role: ConsumableRole;
  qtyMilli: number;
  unit: PartUnit;
  isKit: boolean;
  units: Array<{ assetId: string; name: string; detail: string; reviewHash: string | null; reason: string | null }>;
};

function sourceLines(db: Db, sourceAssetId: string) {
  const lines = db.select({
    id: assetConsumable.id, role: assetConsumable.role, qtyMilli: assetConsumable.qtyMilli,
    partId: part.id, partName: part.name, partVersion: part.updatedAtMs, unit: part.unit,
    tracking: part.trackingMode, isKit: part.isKit, stockMode: part.stockMode, archived: part.archivedAtMs,
  }).from(assetConsumable)
    .innerJoin(part, eq(part.id, assetConsumable.partId))
    .where(eq(assetConsumable.assetId, sourceAssetId)).all();
  // Never suggest a single battery line from a unit that needs several different kinds.
  const batteries = lines.filter(row => row.role === "battery").length;
  return lines.filter(row => row.archived === null && Number.isSafeInteger(row.qtyMilli) && row.qtyMilli > 0 &&
    (row.tracking !== "discrete" || row.qtyMilli % 1000 === 0) &&
    (row.role !== "battery" || (batteries === 1 && row.unit === "pcs" && row.tracking === "discrete" &&
      !row.isKit && row.stockMode === "stocked")));
}

type Line = ReturnType<typeof sourceLines>[number];

/** Battery lines can change required materials on an open task and override a rule's fallback.
 * Be conservative even when overlapping rules or HA links could choose a different winner. */
function batteryExclusions(db: Db, ids: string[], battery: Line) {
  const excluded = new Map<string, string>();
  const rules = db.select({
    scope: conditionRule.scope, assetId: conditionRule.assetId, partId: conditionRule.defaultPartId,
    registryId: conditionRule.haEntityRegistryId, deviceId: haEntity.deviceId,
    procedurePart: procedureMaterial.partId, procedureQty: procedureMaterial.qtyMilli,
  }).from(conditionRule)
    .leftJoin(haEntity, eq(haEntity.registryId, conditionRule.haEntityRegistryId))
    .leftJoin(procedure, eq(procedure.id, conditionRule.procedureId))
    .leftJoin(procedureMaterial, eq(procedureMaterial.versionId, procedure.currentVersionId))
    .where(and(eq(conditionRule.enabled, true), eq(conditionRule.kind, "low_battery"))).all()
    // A published procedure can name materials even if the fallback is empty.
    .filter(rule => (rule.partId && (rule.partId !== battery.partId || battery.qtyMilli !== 1000)) ||
      (rule.procedurePart && (rule.procedurePart !== battery.partId || rule.procedureQty !== battery.qtyMilli)));
  const registry = new Set<string>();
  const devices = new Set<string>();
  const differentRule = "A battery rule specifies a different supply or amount.";
  for (const rule of rules) {
    if (rule.scope === "all_batteries") {
      for (const id of ids) excluded.set(id, differentRule);
      break;
    }
    if (rule.scope === "asset" && rule.assetId) excluded.set(rule.assetId, differentRule);
    if (rule.scope === "entity") {
      if (rule.registryId) registry.add(rule.registryId);
      if (rule.deviceId) devices.add(rule.deviceId);
    }
  }
  if (registry.size || devices.size) {
    const links = db.select({
      assetId: assetHaLink.assetId, registryId: assetHaLink.haEntityRegistryId, deviceId: assetHaLink.haDeviceId,
    }).from(assetHaLink).where(and(inArray(assetHaLink.assetId, ids),
      inArray(assetHaLink.linkState, ["active", "renamed"]))).all();
    for (const link of links) {
      if ((link.registryId && registry.has(link.registryId)) ||
        (!link.registryId && link.deviceId && devices.has(link.deviceId))) excluded.set(link.assetId, differentRule);
    }
  }
  const tasks = db.select({ assetId: maintenanceOccurrence.assetId }).from(maintenanceOccurrence)
    .where(and(inArray(maintenanceOccurrence.assetId, ids), eq(maintenanceOccurrence.source, "condition"),
      inArray(maintenanceOccurrence.status, ["pending", "due"]))).all();
  for (const task of tasks) {
    if (task.assetId) excluded.set(task.assetId, "An open task could change its required supplies.");
  }
  return excluded;
}

type Existing = Pick<typeof assetConsumable.$inferSelect, "id" | "partId" | "role" | "qtyMilli">;

function exclusion(line: Line, current: Existing[], batteryReason?: string): string | null {
  const existing = current.find(row => row.partId === line.partId && row.role === line.role);
  if (existing) return existing.qtyMilli === line.qtyMilli ? "Already set up." : "A different amount is saved.";
  if (current.some(row => row.partId === line.partId)) return "This supply already has another role.";
  if (current.some(row => row.role === line.role)) return "Another supply already has this role.";
  if (current.length >= 30) return "All 30 supply lines are in use.";
  if (line.role === "battery" && batteryReason) return batteryReason;
  return null;
}

/** One set of model, supply and condition queries serves all lines. A save restricts reads to
 * the reviewed units. A new matching unit must never be added by a rescan. */
function matches(db: Db, sourceAssetId: string, lines: Line[], targets?: string[], products?: Map<string, EquipmentModel>) {
  if (!lines.length) return null;
  const models = products ?? equipmentModels(db, targets ? [sourceAssetId, ...targets] : undefined);
  const model = models.get(sourceAssetId);
  if (!model?.key) return null;
  const ids = [...models].filter(([, other]) => other.key === model.key).map(([id]) => id);
  const units = db.select({
    id: asset.id, name: asset.name, version: asset.updatedAtMs, code: asset.productCode, ...equipmentPlaceFields,
  }).from(asset)
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(and(inArray(asset.id, ids), eq(asset.status, "installed"), isNull(asset.replacedByAssetId),
      eq(asset.isVirtual, false), ne(asset.category, "software")))
    .orderBy(asc(asset.name), asc(location.name), asc(asset.id)).all();
  const source = units.find(unit => unit.id === sourceAssetId);
  if (!source) return null;
  // A stored product code can distinguish variants even when HA has only a marketing name.
  const others = units.filter(unit => unit.id !== source.id &&
    productIdentifier(unit.code) === productIdentifier(source.code));
  const otherIds = others.map(unit => unit.id);
  const supplies = new Map<string, Existing[]>();
  const battery = lines.find(row => row.role === "battery");
  const blocked = battery && otherIds.length ? batteryExclusions(db, otherIds, battery) : new Map<string, string>();
  if (otherIds.length) {
    const rows = db.select({
      assetId: assetConsumable.assetId, id: assetConsumable.id, partId: assetConsumable.partId,
      role: assetConsumable.role, qtyMilli: assetConsumable.qtyMilli,
    }).from(assetConsumable).where(inArray(assetConsumable.assetId, otherIds)).orderBy(asc(assetConsumable.id)).all();
    for (const row of rows) {
      const current = supplies.get(row.assetId) ?? [];
      current.push(row);
      supplies.set(row.assetId, current);
    }
  }
  return {
    source, model,
    candidates: others.map(unit => {
      const saved = supplies.get(unit.id) ?? [];
      return {
        unit, saved, model: models.get(unit.id),
        reason: (line: Line) => exclusion(line, saved, blocked.get(unit.id)),
      };
    }),
  };
}

/** For the equipment card. Skip model matching entirely when there is no shareable supply. */
export function supplyMatchCounts(db: Db, sourceAssetId: string, products?: Map<string, EquipmentModel>): Map<string, number> {
  const lines = sourceLines(db, sourceAssetId);
  const group = matches(db, sourceAssetId, lines, undefined, products);
  const counts = new Map<string, number>();
  if (group) {
    for (const line of lines) counts.set(line.id, group.candidates.filter(row => !row.reason(line)).length);
  }
  return counts;
}

export function supplyMatches(
  db: Db, request: z.infer<typeof supplyMatchesInput>, targets?: string[],
): SupplyMatchReview {
  const line = sourceLines(db, request.sourceAssetId).find(row => row.id === request.consumableId);
  if (!line) throw conflict("supply_matches_changed");
  const group = matches(db, request.sourceAssetId, [line], targets);
  if (!group) throw conflict("supply_matches_changed");
  const { source, model } = group;
  const symbols = equipmentHouseSymbols(db, group.candidates.map(item => item.unit.id));
  const names = new Map<string, number>();
  for (const { unit } of group.candidates) names.set(unit.name, (names.get(unit.name) ?? 0) + 1);
  const product = [model.manufacturer, model.modelName].filter(Boolean).join(" ");
  const variant = [model.modelCode, source.code].filter((value, i, codes) =>
    value && value !== model.modelName && codes.indexOf(value) === i);
  return {
    sourceName: source.name, product: [product, ...variant].join(" · "),
    partId: line.partId, partName: line.partName, role: line.role, qtyMilli: line.qtyMilli,
    unit: line.unit, isKit: line.isKit,
    units: group.candidates.map(candidate => {
      const { unit, saved } = candidate;
      const reason = candidate.reason(line);
      const symbol = symbols.get(unit.id) ?? null;
      const detail = [
        equipmentPlaceHint(unit), symbol && SYMBOL_LABEL[symbol],
        (names.get(unit.name) ?? 0) > 1 && `Ref …${unit.id.slice(-8)}`,
      ].filter(Boolean).join(" · ");
      const reviewHash = reason ? null : createHash("sha256").update(JSON.stringify([
        request.accountId, source, model, line, unit, candidate.model, symbol, saved,
      ])).digest("hex");
      return { assetId: unit.id, name: unit.name, detail, reason, reviewHash };
    }),
  };
}
