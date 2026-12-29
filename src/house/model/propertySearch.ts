import { symbolTerms } from "@/features/assets/houseSymbols";
import { ENDPOINT_KIND_SHORT } from "@/features/projects/infraEndpoint";
import type { EndpointDto } from "@/features/projects/wire";
import { searchTerms } from "@/features/search/terms";
import type { PlaceableEquipment, RoomEquipmentAssignment, RouteSave } from "../store/dataApi";
import type { ManifestIndex } from "./manifestIndex";
import type { PropertyTreeNode } from "./propertyTree";

export type BrowseCategory = "places" | "equipment" | "furniture" | "infrastructure" | "trees";

export const isPlace = (node: PropertyTreeNode) =>
  node.kind === "building" || node.kind === "floor" || node.kind === "room" || node.kind === "outside";

// Retain the model browser's compatibility folding, including marks outside the Latin block.
const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
export const propertyTerms = (query: string) => searchTerms(fold(query));

function searchFields(names: readonly string[], context: string) {
  return { names: names.map(fold), text: fold([...names, context].join(" ")) };
}

/** Exact own names/aliases, then prefixes, then matches with more words in the item's own name. */
function ranked<T extends ReturnType<typeof searchFields>>(rows: T[], terms: string[]) {
  if (!terms.length) return rows;
  const phrase = terms.join(" ");
  const matches = [];
  for (const row of rows) {
    if (!terms.every(term => row.text.includes(term))) continue;
    const score = row.names.includes(phrase) ? terms.length + 2
      : row.names.some(name => name.startsWith(phrase)) ? terms.length + 1
      : terms.filter(term => row.names.some(name => name.includes(term))).length;
    matches.push({ row, score });
  }
  return matches.sort((a, b) => b.score - a.score).map(match => match.row);
}

function names(node: PropertyTreeNode, index: ManifestIndex | null) {
  const location = node.selection?.kind === "room" ? index?.rooms.get(node.selection.id)
    : node.selection?.kind === "floor" ? index?.floors.get(node.selection.id)
    : node.selection?.kind === "building" ? index?.buildings.get(node.selection.id) : undefined;
  return [node.label, location?.name, location && "nameFi" in location ? location.nameFi : null]
    .filter((name): name is string => typeof name === "string" && name.length > 0);
}

export function propertyRows(nodes: Map<string, PropertyTreeNode>, index: ManifestIndex | null) {
  return [...nodes.values()].map(node => {
    const ancestors: PropertyTreeNode[] = [];
    const assigned = node.roomId ? nodes.get(`room:${node.roomId}`) : undefined;
    const room = assigned?.floorId === node.floorId ? assigned : undefined;
    let parent = room ?? (node.parent ? nodes.get(node.parent) : undefined);
    while (parent) {
      ancestors.unshift(parent);
      parent = parent.parent ? nodes.get(parent.parent) : undefined;
    }
    const places = ancestors.filter(isPlace);
    const context = ancestors.flatMap(entry => [...names(entry, index), entry.secondary]);
    if (node.routePlaces) {
      // Include every recorded place in the search for a cross-floor run. Keep these out
      // of the breadcrumb hierarchy, which describes just this row's branch of the tree.
      context.push(node.routePlaces.search);
      for (const id of node.routePlaces.rooms) {
        const room = nodes.get(`room:${id}`);
        if (room) context.push(...names(room, index));
      }
      for (const id of node.routePlaces.floors) {
        const floor = nodes.get(`floor:${id}`);
        if (floor) context.push(...names(floor, index));
      }
    } else {
      context.push(node.secondary);
      if (node.symbol) context.push(symbolTerms(node.symbol));
    }
    return { node, places, location: places.map(place => place.label).join(" · "),
      ...searchFields(names(node, index), context.filter(Boolean).join(" ")) };
  });
}
type PropertyRow = ReturnType<typeof propertyRows>[number];

function matchesCategory(node: PropertyTreeNode, category: BrowseCategory) {
  switch (category) {
    case "places": return isPlace(node) || node.kind === "surface" || node.kind === "element";
    case "equipment": return node.kind === "equipment" && !node.tree;
    case "furniture": return node.kind === "furnishing";
    case "infrastructure": return node.kind === "route";
    case "trees": return node.kind === "equipment" && node.tree;
  }
}

export function visiblePropertyRows(entries: PropertyRow[], current: PropertyTreeNode | undefined,
  category: BrowseCategory | null, terms: string[]) {
  const candidates = entries.filter(({ node, places }) => {
    if (node.kind === "section" || node.kind === "route-group") return false;
    if (category && !matchesCategory(node, category)) return false;
    if (terms.length) return true;
    if (current && !places.includes(current)) {
      const room = current.selection?.kind === "room" && current.selection.id;
      if (!room || current.floorId !== node.floorId || !node.routePlaces?.rooms.has(room)) return false;
    }
    return category !== "places" || places.at(-1) === current;
  });
  const seen = new Set<string>();
  return ranked(candidates, terms).filter(({ node }) => {
    const key = node.selection ? `${node.selection.kind}:${node.selection.id}` : node.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function placeableRows(items: readonly PlaceableEquipment[], assignments: readonly RoomEquipmentAssignment[],
  entries: PropertyRow[]) {
  const rooms = new Map(entries.filter(entry => entry.node.kind === "room").map(entry => [entry.node.id, entry]));
  const assigned = new Map(assignments.map(item => [item.assetId, rooms.get(`room:${item.roomId}`)]));
  return items.map(item => {
    const room = assigned.get(item.assetId);
    return { item, room, ...searchFields([item.name], [item.category, item.status, item.locationName, room?.text].join(" ")) };
  });
}

/** Only carry a semantic room when this row came from a confirmed assignment. */
export type PlaceableRow = PlaceableEquipment & { assignedRoomId?: string };

export function visiblePlaceableRows(rows: ReturnType<typeof placeableRows>, current: PropertyTreeNode | undefined, terms: string[]): PlaceableRow[] {
  // Unassigned records remain discoverable property-wide. Only a confirmed room establishes scope.
  const scoped = terms.length || !current ? rows : rows.filter(({ room }) => room?.node === current || room?.places.includes(current));
  return ranked(scoped, terms).map(({ item, room }) => room?.node.selection?.kind === "room"
    ? { ...item, locationName: room.node.label, assignedRoomId: room.node.selection.id } : item);
}

/** Keep the initial list short without making identical names beyond the first page unreachable. */
export const PLACEMENT_PAGE = 12;

export function placeablePage(items: readonly PlaceableRow[], limit: number) {
  const keyOf = (item: PlaceableEquipment) => fold([item.name, item.locationName, item.category, item.status].join(" "));
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const shown = items.slice(0, limit).map(item => {
    const duplicate = (counts.get(keyOf(item)) ?? 0) > 1;
    const hint = [item.locationName, item.status === "planned" && "Planned",
      item.category.replaceAll("_", " "), duplicate && `Ref ${item.assetId.slice(-6)}`].filter(Boolean).join(" · ");
    return { item, hint };
  });
  return { shown, more: Math.min(PLACEMENT_PAGE, items.length - shown.length) };
}

/** A recorded place establishes scope. A coordinate alone never assigns an endpoint to a room. */
export function visibleEndpointRows(endpoints: readonly EndpointDto[], entries: PropertyRow[],
  current: PropertyTreeNode | undefined, terms: string[]) {
  const modelNodes = new Map<string, PropertyRow>();
  for (const row of entries) {
    const { selection } = row.node;
    if (selection && ["building", "floor", "room", "surface", "element"].includes(selection.kind)) {
      modelNodes.set(selection.id, row);
    }
  }
  const rows = endpoints.flatMap(endpoint => {
    const place = endpoint.modelNodeId && !endpoint.needsReconciliation ? modelNodes.get(endpoint.modelNodeId) : undefined;
    if (!terms.length && current && place?.node !== current && !place?.places.includes(current)) return [];
    return [{
      endpoint,
      location: place?.node.label,
      ...searchFields([endpoint.name], [ENDPOINT_KIND_SHORT[endpoint.kind], place?.text].join(" ")),
    }];
  });
  rows.sort((a, b) => a.endpoint.name.localeCompare(b.endpoint.name) || a.endpoint.id.localeCompare(b.endpoint.id));
  return ranked(rows, terms);
}

/** A run may start and finish at the same endpoint, or share an end with several other runs. */
export function runsByEndpoint(routes: readonly RouteSave[]) {
  const result = new Map<string, RouteSave[]>();
  for (const route of routes) {
    for (const id of new Set([route.fromEndpointId, route.toEndpointId])) {
      if (!id) continue;
      const runs = result.get(id);
      if (runs) runs.push(route);
      else result.set(id, [route]);
    }
  }
  for (const runs of result.values()) {
    runs.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
  return result;
}
