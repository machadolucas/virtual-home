import "server-only";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { equipmentDirectoryLocationId } from "../equipmentHouse";
import { mappedHouseLocations } from "../houseLocations";
import { equipmentPlaceFields, equipmentPlaceParent } from "./equipmentChoices";
import type { Db } from "@/db/client";
import {
  asset,
  location,
  system,
  systemAsset,
  systemLocation,
  type AssetStatus,
  type SystemKind,
  type SystemStatus,
} from "@/db/schema";

export interface SystemMember {
  assetId: string;
  assetName: string;
  locationId?: string | null;
  locationName: string | null;
  parentName?: string | null;
  role: string | null;
  status: AssetStatus;
  replaced: boolean;
  mappedKind: "room" | "floor" | null;
}

export interface SystemRow {
  id: string;
  name: string;
  kind: SystemKind;
  status: SystemStatus;
  description: string | null;
  updatedAtMs: number;
  members: SystemMember[];
  /** Locations the system declares it spans, plus the locations its members sit in. */
  declaredLocations: { id: string; name: string; parentName?: string | null }[];
  memberLocationNames: string[];
}

/** A room can contain many units, and different floors can have rooms with the same name. */
function memberLocationNames(members: SystemMember[]) {
  const places = new Map<string, { name: string; parent: string | null }>();
  for (const member of members) {
    if (member.replaced || (member.status !== "installed" && member.status !== "planned") ||
      member.mappedKind === "floor" || !member.locationId || !member.locationName) continue;
    places.set(member.locationId, { name: member.locationName, parent: member.parentName ?? null });
  }
  const byName = Map.groupBy(places.values(), place => place.name);
  return [...byName.values()].flatMap(group => group.map(({ name, parent }) =>
    group.length > 1 && parent ? `${parent} · ${name}` : name)).sort();
}

/**
 * Every system with its members and coverage in three set-based queries.
 *
 * `system_location` is the declared span and `member locations` is the observed one; the page shows
 * both because disagreement is information (a ventilation system whose members are all upstairs
 * but which declares the whole house is either mis-declared or missing equipment).
 */
export function listSystems(tx: Db): SystemRow[] {
  const systems = tx.select().from(system).orderBy(asc(system.name)).all();
  if (systems.length === 0) return [];

  const ids = systems.map((row) => row.id);

  const membersBySystem = new Map<string, SystemMember[]>();
  for (const row of tx
    .select({
      systemId: systemAsset.systemId,
      assetId: asset.id,
      assetName: asset.name,
      locationId: location.id,
      ...equipmentPlaceFields,
      status: asset.status,
      replacedBy: asset.replacedByAssetId,
      role: systemAsset.role,
    })
    .from(systemAsset)
    .innerJoin(asset, eq(asset.id, systemAsset.assetId))
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(inArray(systemAsset.systemId, ids))
    .orderBy(asc(asset.name), asc(equipmentPlaceParent.name), asc(location.name), asc(asset.id))
    .all()) {
    const members = membersBySystem.get(row.systemId) ?? [];
    members.push({
      assetId: row.assetId,
      assetName: row.assetName,
      locationId: row.locationId,
      locationName: row.locationName,
      parentName: row.parentName,
      mappedKind: mappedKind(row),
      role: row.role,
      status: row.status,
      replaced: row.replacedBy !== null,
    });
    membersBySystem.set(row.systemId, members);
  }

  const locationsBySystem = new Map<string, SystemRow["declaredLocations"]>();
  for (const row of tx
    .select({
      systemId: systemLocation.systemId,
      id: location.id,
      name: location.name,
      parentName: equipmentPlaceParent.name,
    })
    .from(systemLocation)
    .innerJoin(location, eq(location.id, systemLocation.locationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(inArray(systemLocation.systemId, ids))
    .orderBy(asc(location.name), asc(equipmentPlaceParent.name), asc(location.id))
    .all()) {
    const places = locationsBySystem.get(row.systemId) ?? [];
    places.push({ id: row.id, name: row.name, parentName: row.parentName });
    locationsBySystem.set(row.systemId, places);
  }

  return systems.map((row) => {
    const members = membersBySystem.get(row.id) ?? [];
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      status: row.status,
      description: row.description,
      updatedAtMs: row.updatedAtMs,
      members,
      declaredLocations: locationsBySystem.get(row.id) ?? [],
      memberLocationNames: memberLocationNames(members),
    };
  });
}

export function readSystem(tx: Db, systemId: string): SystemRow | null {
  return listSystems(tx).find((row) => row.id === systemId) ?? null;
}

function mappedKind(row: { assignedLocationId: string | null; locationKind: string | null }): SystemMember["mappedKind"] {
  if (row.assignedLocationId !== null) return null;
  return row.locationKind === "room" || row.locationKind === "floor" ? row.locationKind : null;
}

/** Only current units can join. Existing historical members come from the system itself. */
export function systemEquipmentOptions(tx: Db, ids?: readonly string[]) {
  const rows = tx.select({
    id: asset.id,
    name: asset.name,
    manufacturer: asset.manufacturer,
    model: asset.modelName,
    category: asset.category,
    status: asset.status,
    isVirtual: asset.isVirtual,
    placeId: location.id,
    ...equipmentPlaceFields,
  }).from(asset)
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(and(isNull(asset.replacedByAssetId), inArray(asset.status, ["installed", "planned"]),
      ids && inArray(asset.id, [...ids])))
    .orderBy(asc(asset.name), asc(equipmentPlaceParent.name), asc(location.name), asc(asset.id))
    .all();

  // Coverage is a suggestion from the directory's effective room. An explicit assignment,
  // even a zone or a stale room, always takes precedence over a marker in another room.
  const places = mappedHouseLocations(tx, rows.flatMap(row =>
    row.placeId && row.locationKind === "room" ? [row.placeId] : []));
  return rows.map(({ isVirtual, placeId, ...row }) => ({
    ...row,
    mappedKind: mappedKind(row),
    coverageRoomId: row.status === "installed" && !isVirtual && row.category !== "software" && placeId &&
      places.get(placeId)?.selection.kind === "room" ? placeId : null,
  }));
}
