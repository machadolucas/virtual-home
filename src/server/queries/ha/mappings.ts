import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, max } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import {
  asset,
  auditLog,
  conditionRule,
  haArea,
  haEntity,
  haFloor,
  location,
  locationMapping,
  part,
} from "@/db/schema";
import type { MappingLocation, MappingRow, ReviewedMappingRow } from "@/features/settings/mapping";
import { deviceCountsByArea } from "./registry";

type Mapping = typeof locationMapping.$inferSelect;
type Identity = Pick<MappingRow, "haKind" | "haId">;
type Source = Pick<MappingRow, "haKind" | "haId" | "haName" | "haFloorId" | "haFloorName"> & {
  floorLevel: number | null;
};

const key = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export const mappingIdentity = ({ haKind, haId }: Identity) => `${haKind}:${haId}`;

/** Include the parent in the picker review. Two floors can both have a room called Hall. */
export function listMappingLocations(tx: Db, ids?: string[]): MappingLocation[] {
  const parent = alias(location, "mapping_parent");
  return tx.select({
    value: location.id, label: location.name, kind: location.kind, updated: location.updatedAtMs,
    parentId: location.parentId, parentName: parent.name, parentKind: parent.kind,
    model: location.modelRevisionId, node: location.modelNodeId, stale: location.needsReconciliation,
  }).from(location).leftJoin(parent, eq(parent.id, location.parentId))
    .where(ids ? inArray(location.id, ids) : undefined)
    .orderBy(asc(location.sortOrder), asc(location.name), asc(location.id)).all()
    .map(row => ({
      value: row.value, label: row.label, kind: row.kind, hint: row.parentName ?? row.kind, reviewKey: key(row),
    }));
}

/** Ignore registry heartbeat timestamps. A name, parent, level or availability change matters. */
function sources(tx: Db, only?: Identity): Source[] {
  const rows: Source[] = [];
  if (!only || only.haKind === "floor") {
    const floors = tx.select({ haId: haFloor.floorId, haName: haFloor.name, floorLevel: haFloor.level })
      .from(haFloor)
      .where(and(isNull(haFloor.removedAtMs), only && eq(haFloor.floorId, only.haId)))
      .orderBy(asc(haFloor.level), asc(haFloor.name)).all();
    for (const floor of floors) rows.push({ haKind: "floor", ...floor, haFloorId: null, haFloorName: null });
  }
  if (!only || only.haKind === "area") {
    const areas = tx.select({
      haId: haArea.areaId, haName: haArea.name, haFloorId: haArea.floorId,
      haFloorName: haFloor.name, floorLevel: haFloor.level,
    }).from(haArea)
      .leftJoin(haFloor, and(eq(haFloor.floorId, haArea.floorId), isNull(haFloor.removedAtMs)))
      .where(and(isNull(haArea.removedAtMs), only && eq(haArea.areaId, only.haId)))
      .orderBy(asc(haArea.name)).all();
    for (const area of areas) rows.push({ haKind: "area", ...area });
  }
  return rows;
}

// The row disappears on clear. Remember its last deletion by stable HA identity so an old
// "not mapped" review cannot silently recreate a decision someone has since cleared.
function lastClears(tx: Db, only?: Identity) {
  return new Map(tx.select({ source: auditLog.entityId, last: max(auditLog.id) }).from(auditLog)
    .where(and(eq(auditLog.entityTable, "location_mapping"), eq(auditLog.action, "deleted"),
      only && eq(auditLog.entityId, mappingIdentity(only))))
    .groupBy(auditLog.entityId).all().map(row => [row.source, row.last]));
}

function reviewKeys(source: Source, decision: Mapping | undefined, target: MappingLocation | undefined,
  clears: ReadonlyMap<string, string | null>) {
  const lastClear = clears.get(mappingIdentity(source));
  return {
    sourceKey: key(source),
    decisionKey: decision ? key([decision, target?.reviewKey]) : lastClear ? key(["cleared", lastClear]) : null,
  };
}

/** Re-read only the source and up to two locations inside the decision transaction. */
export function currentMappingReview(tx: Db, identity: Identity, decision: Mapping | undefined, choice: string | null) {
  const source = sources(tx, identity)[0];
  if (!source || (source.haFloorId !== null && source.haFloorName === null)) return null;
  const ids = new Set([decision?.locationId, choice].filter((id): id is string => !!id));
  const places = ids.size ? listMappingLocations(tx, [...ids]) : [];
  return {
    ...reviewKeys(source, decision, places.find(place => place.value === decision?.locationId),
      decision ? new Map() : lastClears(tx, identity)),
    selected: places.find(place => place.value === choice),
  };
}

/** Read the same review keys once for the whole area picker. A removed area still
 * occupies its confirmed room until someone explicitly changes that decision. */
export function areaMatchReview(tx: Db) {
  const decisions = tx.select().from(locationMapping).where(eq(locationMapping.haKind, "area")).all();
  const byArea = new Map(decisions.map(row => [row.haId, row]));
  const occupied = new Set(decisions.filter(row => row.source === "confirmed").map(row => row.locationId));
  const targets = decisions.filter(row => row.source !== "rejected").map(row => row.locationId);
  const places = new Map((targets.length ? listMappingLocations(tx, targets) : []).map(row => [row.value, row]));
  const clears = lastClears(tx);
  const areas = sources(tx).flatMap(source => {
    if (source.haKind !== "area" || (source.haFloorId !== null && source.haFloorName === null)) return [];
    const existing = byArea.get(source.haId);
    if (existing?.source === "rejected") return [];
    const { sourceKey, decisionKey } = reviewKeys(source, existing, existing && places.get(existing.locationId), clears);
    return [{
      haId: source.haId, label: source.haName, hint: source.haFloorName ?? "No floor", existing,
      sourceKey, decisionKey: decisionKey ?? key(["undecided", sourceKey]),
    }];
  });
  return { areas, occupied };
}

/** Drive the list from the registry so undecided areas and floors are visible too. */
export function listLocationMappings(tx: Db, locations = listMappingLocations(tx)): ReviewedMappingRow[] {
  const deviceCounts = deviceCountsByArea(tx);
  const places = new Map(locations.map(row => [row.value, row]));
  const decisions = new Map(tx.select().from(locationMapping).all().map(row => [mappingIdentity(row), row]));
  const clears = lastClears(tx);
  return sources(tx).map(source => {
    const decision = decisions.get(mappingIdentity(source));
    const place = decision ? places.get(decision.locationId) : undefined;
    return {
      ...reviewKeys(source, decision, place, clears),
      id: decision?.id ?? null,
      haKind: source.haKind,
      haId: source.haId,
      haName: source.haName,
      haFloorId: source.haFloorId,
      haFloorName: source.haFloorName,
      deviceCount: source.haKind === "area" ? deviceCounts.get(source.haId) ?? 0 : 0,
      locationId: decision?.locationId ?? null,
      locationName: place?.label ?? null,
      source: decision?.source ?? null,
      confidence: decision?.confidence ?? null,
      matchReason: decision?.matchReason ?? null,
      decidedAtMs: decision?.decidedAtMs ?? null,
    };
  });
}

export interface ConditionRuleListRow {
  id: string;
  updatedAtMs: number;
  name: string;
  kind: string;
  scope: string;
  enabled: boolean;
  thresholdPct: number | null;
  clearThresholdPct: number | null;
  sustainMinutes: number | null;
  clearSustainMinutes: number | null;
  assetId: string | null;
  assetName: string | null;
  haEntityRegistryId: string | null;
  entityId: string | null;
  defaultPartId: string | null;
  defaultPartName: string | null;
  titleTemplate: string;
  priority: string;
}

/**
 * Every condition rule, joined to what it watches and what it consumes.
 *
 * A rule with `scope='all_batteries'` watches every canonical battery entity; a rule scoped to an
 * asset or an entity is the exception a person configured. Both are listed together because the
 * question the page answers is "what turns readings into work here".
 */
export function listConditionRules(tx: Db): ConditionRuleListRow[] {
  return tx
    .select({
      id: conditionRule.id,
      updatedAtMs: conditionRule.updatedAtMs,
      name: conditionRule.name,
      kind: conditionRule.kind,
      scope: conditionRule.scope,
      enabled: conditionRule.enabled,
      thresholdPct: conditionRule.thresholdPct,
      clearThresholdPct: conditionRule.clearThresholdPct,
      sustainMinutes: conditionRule.sustainMinutes,
      clearSustainMinutes: conditionRule.clearSustainMinutes,
      assetId: conditionRule.assetId,
      assetName: asset.name,
      haEntityRegistryId: conditionRule.haEntityRegistryId,
      entityId: haEntity.entityId,
      defaultPartId: conditionRule.defaultPartId,
      defaultPartName: part.name,
      titleTemplate: conditionRule.titleTemplate,
      priority: conditionRule.priority,
    })
    .from(conditionRule)
    .leftJoin(asset, eq(asset.id, conditionRule.assetId))
    .leftJoin(haEntity, eq(haEntity.registryId, conditionRule.haEntityRegistryId))
    .leftJoin(part, eq(part.id, conditionRule.defaultPartId))
    .orderBy(asc(conditionRule.kind), asc(conditionRule.name))
    .all();
}
