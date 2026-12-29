import "server-only";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, assetPlacement, householdSetting, location, modelNode, modelRevision } from "@/db/schema";
import { isPlacementSymbol, type PlacementSymbol } from "@/house/model/placementSymbols";
import { mappedHouseLocations } from "./houseLocations";

/** A mapped floor identifies the marker's reference level. It can also contain outdoor positions. */
export const equipmentMappedLocationId = sql<string | null>`(
  select place.id
  from asset_placement p
  join household_setting h on h.id = 'household' and h.current_model_revision_id = p.model_revision_id
  join model_revision r on r.id = p.model_revision_id and r.model_id = h.current_model_id and r.status = 'current'
  join model_node n on n.revision_id = r.id and n.node_id = p.model_node_id and n.kind in ('room','floor')
  join location place on place.model_revision_id = r.id and place.model_node_id = n.node_id
    and place.kind = n.kind and place.needs_reconciliation = 0
  where p.asset_id = ${asset.id} and p.placement_kind = 'body' and p.needs_reconciliation = 0
    and ${asset.isVirtual} = 0 and ${asset.replacedByAssetId} is null and ${asset.status} in ('planned','installed')
    and ((p.pos_x is not null and p.pos_y is not null and p.pos_z is not null)
      or (n.kind = 'room' and p.pos_x is null and p.pos_y is null and p.pos_z is null))
)`;

export const equipmentDirectoryLocationId = sql<string | null>`coalesce(${asset.locationId}, ${equipmentMappedLocationId})`;

export interface EquipmentHouseDestination {
  selection: { kind: "equipment" | "room"; id: string };
  href: string;
  label: string;
  /** Identifies when the map target is the record's own room, rather than a location-only marker. */
  recordedRoomLocationId?: string;
}

function currentPhysicalEquipment(ids?: string[]) {
  return and(ids ? inArray(asset.id, ids) : undefined, eq(asset.isVirtual, false),
    inArray(asset.status, ["planned", "installed"]), isNull(asset.replacedByAssetId));
}

/** Imports stamp matching placements with the current revision. Old markers remain editable in House. */
function currentBodies(db: Db, ids?: string[]) {
  return db.select({
    id: assetPlacement.id, assetId: asset.id, node: modelNode.nodeId, kind: modelNode.kind, name: modelNode.name,
    x: assetPlacement.posX, y: assetPlacement.posY, z: assetPlacement.posZ, symbol: assetPlacement.symbol,
  }).from(assetPlacement)
    .innerJoin(asset, eq(asset.id, assetPlacement.assetId))
    .innerJoin(householdSetting, and(eq(householdSetting.id, "household"),
      eq(householdSetting.currentModelRevisionId, assetPlacement.modelRevisionId)))
    .innerJoin(modelRevision, and(eq(modelRevision.id, assetPlacement.modelRevisionId),
      eq(modelRevision.modelId, householdSetting.currentModelId), eq(modelRevision.status, "current")))
    .innerJoin(modelNode, and(eq(modelNode.revisionId, modelRevision.id), eq(modelNode.nodeId, assetPlacement.modelNodeId)))
    .where(and(currentPhysicalEquipment(ids), inArray(modelNode.kind, ["room", "floor"]),
      eq(assetPlacement.placementKind, "body"), eq(assetPlacement.needsReconciliation, false))).all();
}

function positioned(body: { x: number | null; y: number | null; z: number | null }) {
  return Number.isFinite(body.x) && Number.isFinite(body.y) && Number.isFinite(body.z);
}

/** Automatic symbols may depend on the very category being reviewed. Only use explicit choices. */
export function equipmentHouseSymbols(db: Db, ids?: readonly string[]): Map<string, PlacementSymbol> {
  if (ids?.length === 0) return new Map();
  return savedSymbols(currentBodies(db, ids && [...new Set(ids)]));
}

function savedSymbols(bodies: ReturnType<typeof currentBodies>) {
  const symbols = new Map<string, PlacementSymbol>();
  for (const body of bodies) {
    if (positioned(body) && isPlacementSymbol(body.symbol)) symbols.set(body.assetId, body.symbol);
  }
  return symbols;
}

/** The directory and open record need both, from a single read of the current placements. */
export function equipmentHouseData(db: Db, assetIds: readonly string[]) {
  const ids = [...new Set(assetIds)];
  const bodies = ids.length ? currentBodies(db, ids) : [];
  return { symbols: savedSymbols(bodies), destinations: resolveDestinations(db, ids, bodies) };
}

export function equipmentHouseDestinations(db: Db, assetIds: readonly string[]): Map<string, EquipmentHouseDestination> {
  const ids = [...new Set(assetIds)];
  return resolveDestinations(db, ids, ids.length ? currentBodies(db, ids) : []);
}

/** Physical body placements take precedence over a recorded room. Neither is inferred from a name. */
function resolveDestinations(db: Db, ids: string[], bodies: ReturnType<typeof currentBodies>) {
  const destinations = new Map<string, EquipmentHouseDestination>();
  const locationOnly = new Map<string, EquipmentHouseDestination>();
  for (const body of bodies) {
    if (positioned(body)) {
      destinations.set(body.assetId, {
        selection: { kind: "equipment", id: body.id }, href: `/house?sel=equipment:${encodeURIComponent(body.id)}`, label: "Locate equipment in House",
      });
    } else if (body.x === null && body.y === null && body.z === null && body.kind === "room") {
      locationOnly.set(body.assetId, {
        selection: { kind: "room", id: body.node }, href: `/house?sel=room:${encodeURIComponent(body.node)}`, label: `Show room in House · ${body.name}`,
      });
    }
  }
  if (destinations.size === ids.length) return destinations;

  const rooms = db.select({ assetId: asset.id, locationId: location.id, name: location.name }).from(asset)
    .innerJoin(location, eq(location.id, asset.locationId)).where(and(currentPhysicalEquipment(ids), eq(location.kind, "room"))).all()
    .filter(row => !destinations.has(row.assetId));
  const mapped = mappedHouseLocations(db, rooms.map(room => room.locationId));
  for (const room of rooms) {
    const place = mapped.get(room.locationId);
    if (place?.selection.kind === "room") destinations.set(room.assetId, {
      selection: { kind: "room", id: place.selection.id }, href: place.href, label: `Show room in House · ${room.name}`,
      recordedRoomLocationId: room.locationId,
    });
  }
  for (const [id, room] of locationOnly) if (!destinations.has(id)) destinations.set(id, room);
  return destinations;
}

/** Older shared links used the database equipment ID where the viewer expects a placement ID. */
export function legacyEquipmentHouseHref(db: Db, selection: string): string | null {
  const id = /^asset:([A-Za-z0-9][A-Za-z0-9._:-]*)$/.exec(selection)?.[1];
  if (!id) return null;
  return equipmentHouseDestinations(db, [id]).get(id)?.href ?? `/equipment/${encodeURIComponent(id)}`;
}
