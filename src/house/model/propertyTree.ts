import { MEDIUM_LABELS } from "@/features/projects/infraMedium";
import { routeReferences } from "@/features/projects/routeReferences";
import type { RouteSave } from "../store/dataApi";
import type { HouseLabelPreferences } from "./labelPreferences";
import { displayNameForNode } from "./labelPreferences";
import type { ManifestIndex } from "./manifestIndex";
import { isPlacementSymbol, type PlacementSymbol } from "./placementSymbols";
import { recordedRoutePlaces } from "./recordedRoutePlaces";
import { routePointPlace } from "./routePlaces";
import type { Furnishing, Placement, RouteKind, RouteSystem, Selection } from "./types";

export type PropertyTreeNodeKind =
  | "building"
  | "floor"
  | "section"
  | "room"
  | "surface"
  | "equipment"
  | "route-group"
  | "route"
  | "furnishing"
  | "outside"
  | "element";

export interface PropertyTreeNode {
  id: string;
  label: string;
  secondary?: string;
  depth: number;
  kind: PropertyTreeNodeKind;
  selection: Selection | null;
  furnishingId?: string;
  roomId?: string;
  /** A route has one tree row per floor but can visit several rooms on each. */
  routePlaces?: { rooms: Set<string>; floors: Set<string>; search: string; reference?: string; size?: string };
  symbol?: PlacementSymbol;
  tree?: boolean;
  children: string[];
  parent: string | null;
  floorId?: string;
}

export interface PropertyTreeInput {
  index: ManifestIndex;
  placements: readonly Placement[];
  routes: readonly RouteSave[];
  furnishings: readonly Furnishing[];
  labelPreferences: HouseLabelPreferences;
}

export const ROUTE_SYSTEM_LABEL: Record<RouteSystem, string> = {
  ventilation: "Ventilation",
  water: "Water",
  electrical: "Electrical",
  network: "Network",
  heating: "Heating",
  drainage: "Drainage",
  other: "Other",
};

export const ROUTE_KIND_LABEL: Readonly<Record<RouteKind, string>> = {
  pipe: "Pipes",
  duct: "Ducts",
  cable: "Cables",
  valve: "Valves",
  outlet: "Outlets",
  switch: "Switches",
  junction: "Junctions",
  "access-point": "Access points",
  other: "Other",
};

export const ROUTE_KIND_ORDER: readonly RouteKind[] = [
  "pipe",
  "duct",
  "cable",
  "valve",
  "outlet",
  "switch",
  "junction",
  "access-point",
  "other",
];

const OUTDOOR_ZONES = [
  { kind: "terrain", name: "Yard" },
  { kind: "terrace", name: "Terrace" },
  { kind: "balcony", name: "Balcony" },
] as const;

/** Scope comes from recorded points, including a riser's last vertex. A room without a
 * floor stamp still belongs under its known parent. Never assign a room from geometry. */
function routeEntry(route: RouteSave, index: ManifestIndex, labels: HouseLabelPreferences, reference?: string) {
  const floors = new Set<string>();
  const rooms = new Set<string>();
  const stale = route.needsReconciliation || route.modelId !== index.modelId;
  if (!stale) {
    for (let i = 0; i < route.points.length; i++) {
      const { floorId, roomId } = routePointPlace(route, i);
      if (floorId && index.floors.has(floorId)) floors.add(floorId);
      const room = roomId ? index.rooms.get(roomId) : undefined;
      if (room && (!floorId || room.floorId === floorId) && index.floors.has(room.floorId)) {
        rooms.add(room.id);
        floors.add(room.floorId);
      }
    }
  }
  const medium = route.medium ? MEDIUM_LABELS[route.medium] : ROUTE_SYSTEM_LABEL[route.system];
  const stage = route.lifecycle === "planned" ? "Planned" : route.lifecycle === "removed" ? "Removed" : "Installed";
  const size = route.nominalSize?.trim() || undefined;
  const search = [route.system, ROUTE_KIND_LABEL[route.kind], medium, stage, route.certainty, size, reference].filter(Boolean).join(" ");
  const path = stale ? "Location needs review" : recordedRoutePlaces(route, index, labels).join(" → ");
  return {
    route,
    routePlaces: { floors, rooms, search, reference, size },
    secondary: [medium, size, stage, reference, path || "Location not recorded"].filter(Boolean).join(" · "),
  };
}

/** Build the semantic navigation tree independently of React's expanded/focused row state. */
export function buildPropertyTree({
  index,
  placements,
  routes,
  furnishings,
  labelPreferences,
}: PropertyTreeInput): Map<string, PropertyTreeNode> {
  const map = new Map<string, PropertyTreeNode>();
  const add = (node: PropertyTreeNode) => map.set(node.id, node);
  const append = (parentId: string, node: PropertyTreeNode) => {
    map.get(parentId)!.children.push(node.id);
    add(node);
  };

  const references = routeReferences(routes.map(({ id, name, medium, system }) => ({ id, name, medium: medium ?? system })));
  const runs = routes.map(route => routeEntry(route, index, labelPreferences, references.get(route.id)));
  const byFloor = new Map<string, typeof runs>();
  for (const run of runs) {
    for (const floorId of run.routePlaces.floors) {
      const floorRuns = byFloor.get(floorId) ?? [];
      floorRuns.push(run);
      byFloor.set(floorId, floorRuns);
    }
  }
  const currentSymbol = (placement: Placement) => placement.isCurrentPlacement &&
    placement.modelId === index.modelId && isPlacementSymbol(placement.symbol) ? placement.symbol : undefined;

  const addFloorContents = (parentId: string, floorId: string, depth: number) => {
    const roomsId = `section:${floorId}:rooms`;
    append(parentId, section(roomsId, "Rooms", depth, parentId, floorId));
    for (const room of index.roomsByFloor.get(floorId) ?? []) {
      const rid = `room:${room.id}`;
      const roomLabel = displayNameForNode(room.id, room.name, labelPreferences);
      append(roomsId, {
        id: rid,
        label: roomLabel,
        secondary: [roomLabel === room.name ? room.nameFi : null, room.kind && room.kind !== "room" ? room.kind : null]
          .filter(Boolean)
          .join(" · ") || undefined,
        depth: depth + 1,
        kind: "room",
        selection: { kind: "room", id: room.id },
        children: [],
        parent: roomsId,
        floorId,
      });
      for (const surfaceId of index.roomSurfaces.get(room.id) ?? []) {
        const surface = index.surfaces.get(surfaceId);
        if (!surface) continue;
        append(rid, {
          id: `surface:${surfaceId}`,
          label: `${surface.kind}${surface.role ? ` · ${surface.role}` : ""}`,
          secondary: surfaceId,
          depth: depth + 2,
          kind: "surface",
          selection: { kind: "surface", id: surfaceId },
          children: [],
          parent: rid,
          floorId,
        });
      }
    }

    const equipmentId = `section:${floorId}:equipment`;
    append(parentId, section(equipmentId, "Equipment", depth, parentId, floorId));
    for (const placement of placements.filter((item) => item.floorId === floorId && item.roomId)) {
      append(equipmentId, {
        id: `equipment:${placement.id}`,
        label: placement.name,
        secondary: locationName(index, placement.roomId, labelPreferences),
        depth: depth + 1,
        kind: "equipment",
        selection: { kind: "equipment", id: placement.id },
        roomId: placement.roomId ?? undefined,
        symbol: currentSymbol(placement),
        tree: placement.symbol === "tree",
        children: [],
        parent: equipmentId,
        floorId,
      });
    }

    const infrastructureId = `section:${floorId}:infrastructure`;
    append(parentId, section(infrastructureId, "Infrastructure", depth, parentId, floorId));
    const floorRoutes = byFloor.get(floorId) ?? [];
    for (const routeKind of ROUTE_KIND_ORDER) {
      const matching = floorRoutes.filter(({ route }) => route.kind === routeKind);
      if (matching.length === 0) continue;
      const groupId = `route-group:${floorId}:${routeKind}`;
      append(infrastructureId, {
        id: groupId,
        label: ROUTE_KIND_LABEL[routeKind],
        depth: depth + 1,
        kind: "route-group",
        selection: null,
        children: [],
        parent: infrastructureId,
        floorId,
      });
      for (const { route, routePlaces, secondary } of matching) {
        append(groupId, {
          id: `route:${floorId}:${route.id}`,
          label: route.name,
          secondary,
          routePlaces,
          depth: depth + 2,
          kind: "route",
          selection: { kind: "route", id: route.id },
          children: [],
          parent: groupId,
          floorId,
        });
      }
    }

    const furnitureId = `section:${floorId}:furniture`;
    append(parentId, section(furnitureId, "Furniture", depth, parentId, floorId));
    for (const item of furnishings.filter((furnishing) => furnishing.floorId === floorId)) {
      append(furnitureId, {
        id: `furnishing:${item.id}`,
        label: item.name,
        secondary: locationName(index, item.roomId, labelPreferences),
        depth: depth + 1,
        kind: "furnishing",
        selection: null,
        furnishingId: item.id,
        roomId: item.roomId ?? undefined,
        children: [],
        parent: furnitureId,
        floorId,
      });
    }
  };

  for (const building of index.buildings.values()) {
    const floors = index.floorsByBuilding.get(building.id) ?? [];
    const secondary = building.placementStatus === "verified" ? undefined : `placement ${building.placementStatus}`;
    if (floors.length === 1) {
      const floor = floors[0]!;
      const fid = `floor:${floor.id}`;
      add({
        id: fid,
        label: displayNameForNode(building.id, building.name, labelPreferences),
        secondary,
        depth: 0,
        kind: "floor",
        selection: { kind: "floor", id: floor.id },
        children: [],
        parent: null,
        floorId: floor.id,
      });
      addFloorContents(fid, floor.id, 1);
      continue;
    }

    const bid = `building:${building.id}`;
    add({
      id: bid,
      label: displayNameForNode(building.id, building.name, labelPreferences),
      secondary,
      depth: 0,
      kind: "building",
      selection: { kind: "building", id: building.id },
      children: [],
      parent: null,
    });
    for (const floor of floors) {
      const fid = `floor:${floor.id}`;
      const floorLabel = displayNameForNode(floor.id, floor.name, labelPreferences);
      append(bid, {
        id: fid,
        label: floorLabel,
        secondary: floorLabel === floor.name ? floor.nameFi ?? undefined : undefined,
        depth: 1,
        kind: "floor",
        selection: { kind: "floor", id: floor.id },
        children: [],
        parent: bid,
        floorId: floor.id,
      });
      addFloorContents(fid, floor.id, 2);
    }
  }

  // A run without a reliable place must still be discoverable for review at property level.
  const unassignedRuns = runs.filter(run => run.routePlaces.floors.size === 0);
  if (unassignedRuns.length) {
    const parent = "section:unassigned-routes";
    add({ id: parent, label: "Infrastructure", depth: 0, kind: "section", selection: null, children: [], parent: null });
    for (const { route, routePlaces, secondary } of unassignedRuns) {
      append(parent, {
        id: `unassigned-route:${route.id}`, label: route.name, secondary, routePlaces, depth: 1,
        kind: "route", selection: { kind: "route", id: route.id }, children: [], parent,
      });
    }
  }

  const outdoorPlacements = placements.filter((placement) => !placement.roomId);
  const zones = OUTDOOR_ZONES.map((zone) => {
    const element = [...index.elements.values()].find((candidate) => candidate.kind === zone.kind);
    return element ? { ...zone, elementId: element.id } : null;
  }).filter((zone): zone is (typeof OUTDOOR_ZONES)[number] & { elementId: string } => zone !== null);

  if (zones.length > 0 || outdoorPlacements.length > 0) {
    add({
      id: "outside",
      label: "Outside",
      secondary: outdoorPlacements.length > 0 ? `${outdoorPlacements.length} placed` : undefined,
      depth: 0,
      kind: "outside",
      selection: null,
      children: [],
      parent: null,
    });
    for (const zone of zones) {
      append("outside", {
        id: `element:${zone.elementId}`,
        label: zone.name,
        secondary: zone.elementId,
        depth: 1,
        kind: "element",
        selection: { kind: "element", id: zone.elementId },
        children: [],
        parent: "outside",
      });
    }
    for (const placement of outdoorPlacements) {
      append("outside", {
        id: `equipment:${placement.id}`,
        label: placement.name,
        secondary: "outside",
        depth: 1,
        kind: "equipment",
        selection: { kind: "equipment", id: placement.id },
        symbol: currentSymbol(placement),
        tree: placement.symbol === "tree",
        children: [],
        parent: "outside",
        floorId: placement.floorId,
      });
    }
  }

  const unassignedFurniture = furnishings.filter((item) => !index.floors.has(item.floorId));
  if (unassignedFurniture.length > 0) {
    const parentId = "section:unassigned-furniture";
    add({
      id: parentId,
      label: "Furniture needing a floor",
      secondary: `${unassignedFurniture.length}`,
      depth: 0,
      kind: "section",
      selection: null,
      children: [],
      parent: null,
    });
    for (const item of unassignedFurniture) {
      append(parentId, {
        id: `furnishing:${item.id}`,
        label: item.name,
        secondary: "Needs a floor",
        depth: 1,
        kind: "furnishing",
        selection: null,
        furnishingId: item.id,
        children: [],
        parent: parentId,
      });
    }
  }

  return map;
}

function section(id: string, label: string, depth: number, parent: string, floorId: string): PropertyTreeNode {
  return { id, label, depth, kind: "section", selection: null, children: [], parent, floorId };
}

function locationName(
  index: ManifestIndex,
  roomId: string | null,
  preferences: HouseLabelPreferences,
): string | undefined {
  if (!roomId) return undefined;
  const room = index.rooms.get(roomId);
  return room ? displayNameForNode(room.id, room.name, preferences) : roomId;
}
