import "server-only";
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { readTx, type Db } from "@/db/client";
import { asset, assetHaLink, attachmentLink, haDevice, haEntity, location, maintenancePlan, system, systemAsset } from "@/db/schema";
import { duplicateReferences } from "@/features/projects/routeReferences";
import { searchTerms } from "@/features/search/terms";
import { homeSystemExample } from "../assets/houseGroups";

export interface HomeEquipmentExample {
  id: string;
  label: string;
  source: "manual" | "connections";
  hasSchedule: boolean;
}

export type HomeMembership =
  | { kind: "single"; id: string; name: string; otherCount: number }
  | { kind: "multiple"; count: number };

/** A saved membership is independent of the unit's House symbol or suggested group.
 * When it belongs to several active systems, let the user choose on Connections. */
function membershipFor(db: Db, assetId: string): HomeMembership | null {
  const active = db.select({ id: system.id, name: system.name }).from(systemAsset)
    .innerJoin(system, eq(system.id, systemAsset.systemId))
    .where(and(eq(systemAsset.assetId, assetId), eq(system.status, "active"))).all();
  const [only] = active;
  if (!only) return null;
  if (active.length > 1) return { kind: "multiple", count: active.length };
  // Match the Systems directory's current members, including planned units.
  const others = db.select({ total: count() }).from(systemAsset)
    .innerJoin(asset, eq(asset.id, systemAsset.assetId))
    .where(and(eq(systemAsset.systemId, only.id), ne(systemAsset.assetId, assetId),
      inArray(asset.status, ["installed", "planned"]), isNull(asset.replacedByAssetId))).get();
  return { kind: "single", ...only, otherCount: others?.total ?? 0 };
}

/** Keep the manual or HA example, its memberships and the ungrouped suggestion
 * consistent if someone changes the equipment while Today is loading. */
export function homeConnections(db: Db) {
  return readTx(db, tx => {
    const example = homeEquipmentExample(tx);
    return { example, membership: example && membershipFor(tx, example.id), group: homeSystemExample(tx) };
  });
}

/** Give identical names a place when available, then a short reference if still ambiguous. */
function exampleLabel(db: Db, unit: { id: string; name: string }) {
  const name = searchTerms(unit.name).join(" ");
  const peers = db.select({ id: asset.id, name: asset.name, place: location.name })
    .from(asset).leftJoin(location, eq(location.id, asset.locationId))
    .where(and(inArray(asset.status, ["installed", "planned"]), isNull(asset.replacedByAssetId)))
    .all().filter(row => searchTerms(row.name).join(" ") === name);
  if (peers.length < 2) return unit.name;
  const place = peers.find(row => row.id === unit.id)?.place;
  const reference = duplicateReferences(peers, row => searchTerms(row.place ?? "").join(" ")).get(unit.id);
  return [unit.name, place, reference].filter(Boolean).join(" · ");
}

/** Use the same verified unit in Equipment and Plans. Names and models never establish a link. */
export function homeEquipmentExample(db: Db): HomeEquipmentExample | null {
  const fields = { id: asset.id, name: asset.name };
  const installed = and(eq(asset.status, "installed"), isNull(asset.replacedByAssetId), eq(asset.isVirtual, false));
  const manual = db.select(fields).from(attachmentLink)
    .innerJoin(asset, eq(asset.id, attachmentLink.entityId))
    .where(and(installed, eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.role, "manual")))
    .orderBy(desc(asset.updatedAtMs), asc(asset.id))
    .limit(1).get();
  const unit = manual ?? db.select(fields).from(assetHaLink)
    .innerJoin(asset, eq(asset.id, assetHaLink.assetId))
    .leftJoin(haDevice, eq(haDevice.deviceId, assetHaLink.haDeviceId))
    .leftJoin(haEntity, eq(haEntity.registryId, assetHaLink.haEntityRegistryId))
    .where(and(installed, inArray(assetHaLink.linkState, ["active", "renamed"]), or(
      and(eq(assetHaLink.linkKind, "device"), isNotNull(haDevice.deviceId), isNull(haDevice.removedAtMs)),
      and(eq(assetHaLink.linkKind, "entity"), isNotNull(haEntity.registryId), isNull(haEntity.removedAtMs)),
    )))
    .orderBy(desc(asset.updatedAtMs), asc(asset.id))
    .limit(1).get();
  if (!unit) return null;

  const schedule = db.select({ id: maintenancePlan.id }).from(maintenancePlan)
    .where(and(eq(maintenancePlan.assetId, unit.id), inArray(maintenancePlan.status, ["active", "paused"]),
      inArray(maintenancePlan.scheduleKind, ["fixed_calendar", "seasonal_window", "interval_from_completion"])))
    .limit(1).get();
  return {
    id: unit.id,
    label: exampleLabel(db, unit),
    source: manual ? "manual" : "connections",
    hasSchedule: Boolean(schedule),
  };
}
