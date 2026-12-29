import "server-only";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, assetPlacement, householdSetting, location, modelNode, modelRevision } from "@/db/schema";
import { isPlacementSymbol, type PlacementSymbol } from "@/house/model/placementSymbols";
import { mappedHouseLocations } from "./houseLocations";

export { equipmentDirectoryLocationId, equipmentMappedLocationId } from "@/db/equipmentLocation";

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
    id: assetPlacement.id, assetId: asset.id, modelId: modelRevision.modelId,
    node: modelNode.nodeId, kind: modelNode.kind, name: modelNode.name,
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

export interface EquipmentHouseMarker {
  id: string;
  modelId: string;
  node: string;
  kind: string;
  symbol: PlacementSymbol | null;
}

/** The marker and its room remain distinct from an explicitly assigned equipment room. */
function markerIndex(bodies: ReturnType<typeof currentBodies>) {
  const markers = new Map<string, EquipmentHouseMarker>();
  for (const body of bodies) {
    if (!positioned(body)) continue;
    const { id, modelId, node, kind, symbol } = body;
    markers.set(body.assetId, { id, modelId, node, kind, symbol: isPlacementSymbol(symbol) ? symbol : null });
  }
  return markers;
}

export function equipmentHouseMarkers(db: Db, ids: string[]) {
  return markerIndex(ids.length ? currentBodies(db, ids) : []);
}

/** The directory and open record need both, from a single read of the current placements. */
export function equipmentHouseData(db: Db, assetIds: readonly string[]) {
  const ids = [...new Set(assetIds)];
  const bodies = ids.length ? currentBodies(db, ids) : [];
  return { symbols: savedSymbols(bodies), markers: markerIndex(bodies), destinations: resolveDestinations(db, ids, bodies) };
}

/** Read placements once for filtering, then resolve room links only for the visible results. */
export function equipmentHouseIndex(db: Db) {
  const bodies = currentBodies(db);
  return {
    symbols: savedSymbols(bodies),
    destinationsFor(assetIds: readonly string[]) {
      const ids = new Set(assetIds);
      return resolveDestinations(db, [...ids], bodies.filter(row => ids.has(row.assetId)));
    },
  };
}

/** Systems searches all equipment by symbol but only renders map links for actual members. */
export function systemHouseData(db: Db, memberIds: readonly string[]) {
  const index = equipmentHouseIndex(db);
  return { symbols: index.symbols, destinations: index.destinationsFor(memberIds) };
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
