import "server-only";
import { asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { equipmentDirectoryLocationId } from "@/db/equipmentLocation";
import { asset, location, system, systemAsset } from "@/db/schema";
import { symbolTerms } from "@/features/assets/houseSymbols";
import { ASSET_STATUS_LABEL, CATEGORY_LABEL, SYSTEM_KIND_LABEL, SYSTEM_STATUS_LABEL } from "@/features/assets/labels";
import { matchesSearchTerms } from "@/features/search/terms";
import { SYMBOL_LABEL } from "@/house/model/placementSymbols";
import { equipmentPlaceFields, equipmentPlaceHint, equipmentPlaceParent } from "../assets/equipmentChoices";
import { equipmentHouseSymbols } from "../equipmentHouse";

type Choice = { id: string; label: string; hint: string };

/** Project history can point to replaced equipment. Use the directory's location rules
 * and verified symbols without applying its active-equipment filter to these records. */
export function projectEquipment(tx: Db, ids?: string[], terms: string[] = []): Choice[] {
  if (ids?.length === 0) return [];
  const rows = tx.select({
    id: asset.id, label: asset.name, status: asset.status, category: asset.category,
    replacement: asset.replacedByAssetId, manufacturer: asset.manufacturer, model: asset.modelName,
    productCode: asset.productCode, ...equipmentPlaceFields,
  }).from(asset)
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(ids && inArray(asset.id, ids))
    .orderBy(asc(asset.name),
      sql`case when ${asset.replacedByAssetId} is null and ${asset.status} = 'installed' then 0 else 1 end`,
      asc(asset.id)).all();
  const symbols = equipmentHouseSymbols(tx, ids);
  const groups = tx.select({
    assetId: systemAsset.assetId, name: system.name, status: system.status,
  }).from(systemAsset).innerJoin(system, eq(system.id, systemAsset.systemId))
    .where(ids && inArray(systemAsset.assetId, ids))
    .orderBy(asc(system.status), asc(system.name), asc(system.id)).all();
  const memberships = new Map<string, string[]>();
  for (const group of groups) {
    const names = memberships.get(group.assetId) ?? [];
    names.push(group.status === "active" ? group.name : `${group.name} (decommissioned)`);
    memberships.set(group.assetId, names);
  }
  const choices: Choice[] = [];
  for (const row of rows) {
    const symbol = symbols.get(row.id);
    const hint = [
      row.replacement ? "Replaced" : ASSET_STATUS_LABEL[row.status],
      equipmentPlaceHint(row), symbol ? SYMBOL_LABEL[symbol] : CATEGORY_LABEL[row.category],
      [row.manufacturer, row.model || row.productCode].filter(Boolean).join(" "),
      memberships.get(row.id)?.join(", "),
    ].filter(Boolean).join(" · ");
    if (matchesSearchTerms(terms, [
      row.label, hint, row.status, CATEGORY_LABEL[row.category], row.productCode, symbolTerms(symbol ?? null),
    ])) choices.push({ id: row.id, label: row.label, hint });
  }
  return choices;
}

/** Search a system and one member together. Multiple matches still occupy one slot. */
export function projectSystems(tx: Db, ids?: string[], terms: string[] = []): Choice[] {
  if (ids?.length === 0) return [];
  const rows = tx.select({
    id: system.id, label: system.name, status: system.status, kind: system.kind, member: asset.name,
  }).from(system)
    .leftJoin(systemAsset, eq(systemAsset.systemId, system.id))
    .leftJoin(asset, eq(asset.id, systemAsset.assetId))
    .where(ids && inArray(system.id, ids))
    .orderBy(asc(system.name), asc(system.status), asc(system.id), asc(asset.name)).all();
  const choices = new Map<string, Choice>();
  for (const row of rows) {
    if (choices.has(row.id)) continue;
    const hint = [SYSTEM_KIND_LABEL[row.kind], SYSTEM_STATUS_LABEL[row.status]].join(" · ");
    const direct = matchesSearchTerms(terms, [row.label, hint]);
    if (!direct && !matchesSearchTerms(terms, [row.label, hint, row.member])) continue;
    choices.set(row.id, {
      id: row.id, label: row.label, hint: !direct && row.member ? `${hint} · Includes ${row.member}` : hint,
    });
  }
  return [...choices.values()];
}
