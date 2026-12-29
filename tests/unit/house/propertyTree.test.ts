import { describe, expect, it } from "vitest";
import { EMPTY_LABEL_PREFERENCES } from "@/house/model/labelPreferences";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import { PLACEMENT_PAGE, placeablePage, placeableRows, propertyRows, propertyTerms, visiblePlaceableRows, visiblePropertyRows } from "@/house/model/propertySearch";
import { buildPropertyTree } from "@/house/model/propertyTree";
import type { Furnishing, Manifest, Placement, Route } from "@/house/model/types";
import { FIXTURE_DIR, loadManifest } from "./glb";

const manifest = loadManifest(FIXTURE_DIR);
const index = buildManifestIndex(manifest);

it("reaches an unplaced unit past the first twelve even when all labels match", () => {
  const items = Array.from({ length: 25 }, (_, n) => ({
    assetId: `pending-${String(n).padStart(6, "0")}`, name: "Temperature probe",
    category: "sensor", locationName: "Workshop", status: "planned",
  }));
  const rows = visiblePlaceableRows(placeableRows(items, [], []), undefined, propertyTerms("planned probe workshop"));
  const first = placeablePage(rows, PLACEMENT_PAGE);
  expect(first.shown).toHaveLength(12);
  expect(first.more).toBe(12);
  expect(placeablePage(rows, 24).more).toBe(1);
  const all = placeablePage(rows, 36);
  expect(all.more).toBe(0);
  expect(all.shown.map(row => row.item.assetId)).toEqual(items.map(item => item.assetId));
  expect(new Set(all.shown.map(row => row.hint)).size).toBe(25);
});

const placement: Placement = {
  id: "equipment-one",
  modelId: manifest.modelId,
  equipmentId: "asset-one",
  name: "Heat pump",
  position: [1, 0, 1],
  rotationYDeg: 0,
  mount: { kind: "floor", height: 0 },
  floorId: "f-lower",
  roomId: "r-l-a",
  surfaceId: null,
  locationNote: "",
  photoId: null,
  entityId: null,
  symbol: null,
  category: "hvac",
};

const furnishing: Furnishing = {
  id: "furniture-one",
  modelId: manifest.modelId,
  kind: "chair",
  name: "Reading chair",
  position: [1, 0, 1],
  rotationYDeg: 0,
  widthM: 0.5,
  depthM: 0.5,
  heightM: 0.8,
  floorId: "f-lower",
  roomId: "r-l-a",
};

const route: Route = {
  id: "route-one",
  modelId: manifest.modelId,
  name: "Main supply",
  system: "water",
  kind: "pipe",
  points: [[1, 0, 1], [1, 2.7, 1], [2, 2.7, 1]],
  segments: [
    { floorId: "f-lower", roomId: "r-l-a" },
    { floorId: "f-lower", roomId: "r-l-a" },
  ],
  pointPlaces: [
    { floorId: "f-lower", roomId: "r-l-a" },
    { floorId: "f-lower", roomId: "r-l-a" },
    { floorId: "f-upper", roomId: "r-u-a" },
  ],
  certainty: "measured",
  lifecycle: "installed",
  endpoints: [],
  photoIds: [],
};

const build = (over: Partial<Parameters<typeof buildPropertyTree>[0]> = {}) =>
  buildPropertyTree({
    index,
    placements: [placement],
    routes: [route],
    furnishings: [furnishing],
    labelPreferences: EMPTY_LABEL_PREFERENCES,
    ...over,
  });

describe("property tree model", () => {
  it("gives every floor the four stable sections without duplicating equipment under rooms", () => {
    const nodes = build();
    const floor = nodes.get("floor:f-lower")!;
    expect(floor.children.map((id) => nodes.get(id)?.label)).toEqual([
      "Rooms",
      "Equipment",
      "Infrastructure",
      "Furniture",
    ]);

    expect(nodes.get("section:f-lower:equipment")?.children).toEqual(["equipment:equipment-one"]);
    expect(nodes.get("room:r-l-a")?.children).not.toContain("equipment:equipment-one");
    expect([...nodes.keys()].filter((id) => id === "equipment:equipment-one")).toHaveLength(1);
    expect(nodes.get("section:f-lower:furniture")?.children).toEqual(["furnishing:furniture-one"]);
  });

  it("groups infrastructure by kind and includes a run on each floor it crosses", () => {
    const nodes = build();
    expect(nodes.get("section:f-lower:infrastructure")?.children).toEqual([
      "route-group:f-lower:pipe",
    ]);
    expect(nodes.get("route-group:f-lower:pipe")?.label).toBe("Pipes");
    expect(nodes.get("route-group:f-lower:pipe")?.children).toEqual([
      "route:f-lower:route-one",
    ]);
    expect(nodes.get("route-group:f-upper:pipe")?.children).toEqual([
      "route:f-upper:route-one",
    ]);
    expect(nodes.get("route:f-upper:route-one")?.selection).toEqual({ kind: "route", id: "route-one" });
  });

  it("keeps the single-floor building fold while placing sections below the folded floor row", () => {
    const floor = manifest.floors[0]!;
    const building = manifest.buildings[0]!;
    const singleFloorManifest: Manifest = {
      ...manifest,
      buildings: [{ ...building, floorIds: [floor.id] }],
      floors: [floor],
      rooms: manifest.rooms.filter((room) => room.floorId === floor.id),
    };
    const nodes = build({ index: buildManifestIndex(singleFloorManifest), routes: [] });
    expect(nodes.has(`building:${building.id}`)).toBe(false);
    expect(nodes.get(`floor:${floor.id}`)?.label).toBe(building.name);
    expect(nodes.get(`floor:${floor.id}`)?.children).toEqual([
      `section:${floor.id}:rooms`,
      `section:${floor.id}:equipment`,
      `section:${floor.id}:infrastructure`,
      `section:${floor.id}:furniture`,
    ]);
  });

  it("keeps furniture with a removed floor reachable for reassignment", () => {
    const nodes = build({ furnishings: [{ ...furnishing, id: "stale-chair", floorId: "removed-floor" }] });
    expect(nodes.get("section:unassigned-furniture")?.children).toEqual(["furnishing:stale-chair"]);
    expect(nodes.get("furnishing:stale-chair")?.secondary).toBe("Needs a floor");
  });
});

describe("property browser search", () => {
  const nodes = build({
    placements: [{ ...placement, name: "Water sensor" }],
    furnishings: [{ ...furnishing, name: "Sensor" }, { ...furnishing, id: "shelf", name: "Sensor shelf" }],
    labelPreferences: { ...EMPTY_LABEL_PREFERENCES, names: { "r-l-a": "Studio" } },
  });
  const entries = propertyRows(nodes, index);
  const room = nodes.get("room:r-l-a");
  const floor = nodes.get("floor:f-lower");
  const building = floor?.parent ? nodes.get(floor.parent) : undefined;
  const items = [
    { assetId: "spare", name: "Spare sensor", category: "other", status: "installed", locationName: null },
    { assetId: "gauge", name: "Sensor gauge", category: "other", status: "planned", locationName: "Studio" },
  ];
  const unplaced = placeableRows(items, [{ assetId: "spare", name: "Spare sensor", roomId: "r-l-a" }], entries);

  it("finds a single run in every recorded room including the last point of a riser", () => {
    const browse = (scope?: string, query = "") =>
      visiblePropertyRows(entries, scope ? nodes.get(scope) : undefined, "infrastructure", propertyTerms(query));
    const result = browse();
    expect(result).toHaveLength(1);
    expect(result[0]?.node.secondary).toBe("Water · Installed · Studio · Lower floor → Upper room · Upper floor");
    for (const id of ["room:r-l-a", "floor:f-lower", "room:r-u-a", "floor:f-upper"]) {
      expect(nodes.has(id)).toBe(true);
      expect(browse(id)).toHaveLength(1);
      expect(browse(id)[0]?.node.floorId).toBe(nodes.get(id)?.floorId);
    }
    expect(browse("room:r-l-b")).toEqual([]);
    // Text search spans the whole property, even after browsing into another room.
    for (const query of ["studio SUPPLY", "supply huone", "ylakerta water", "studio upper pipes", "2. kerros installed"]) {
      expect(browse("room:r-l-b", query).map(row => row.node.label)).toEqual(["Main supply"]);
    }
  });

  it("finds a pipe by size or reference and keeps one identifier for its two floors", () => {
    const tree = build({ routes: [
      { ...route, id: "route-east-00000001", nominalSize: "DN 25", medium: "hot_water" },
      { ...route, id: "route-west-00000002", nominalSize: "DN 32", medium: "hot_water" },
      { ...route, id: "only", nominalSize: null },
    ] });
    const rows = propertyRows(tree, index);
    const find = (query: string) => visiblePropertyRows(rows, undefined, "infrastructure", propertyTerms(query));
    expect(find("DN 32 hot")).toHaveLength(1);
    expect(find("DN 32 hot")[0]?.node.secondary).toContain("DN 32 · Installed · Ref …00000002");
    expect(find("Ref 00000001").map(row => row.node.selection)).toEqual([{ kind: "route", id: "route-east-00000001" }]);
    for (const floor of ["f-upper", "f-lower"]) {
      expect(tree.get(`route:${floor}:route-east-00000001`)?.routePlaces?.reference).toBe("Ref …00000001");
      expect(tree.get(`route:${floor}:only`)?.routePlaces?.reference).toBeUndefined();
    }
  });

  it("indexes recorded medium and lifecycle, accepts room-only stamps, and uses old span locations", () => {
    const tree = build({ routes: [
      { ...route, id: "hot", name: "Riser", medium: "hot_water", lifecycle: "planned",
        pointPlaces: [{ floorId: null, roomId: "r-l-b" }, { floorId: "f-lower", roomId: "r-l-a" },
          { floorId: null, roomId: "r-l-b" }] },
      { ...route, id: "old", name: "Archive", pointPlaces: undefined, lifecycle: "removed" },
    ] });
    const rows = propertyRows(tree, index);
    function find(query: string, scope?: string) {
      return visiblePropertyRows(rows, scope ? tree.get(scope) : undefined, "infrastructure", propertyTerms(query));
    }
    expect(find("planned hot").map(row => row.node.label)).toEqual(["Riser"]);
    expect(find("removed water").map(row => row.node.label)).toEqual(["Archive"]);
    expect(find("", "room:r-l-b").map(row => row.node.label)).toEqual(["Riser"]);
    expect(find("", "room:r-l-b")[0]?.node.secondary).toContain("Room B · Floor not recorded");
    expect(find("", "room:r-l-a")).toHaveLength(2);
    expect(find("", "room:r-u-a")).toEqual([]);
  });

  it("keeps paths with missing, conflicting or stale references findable without implying a room", () => {
    const tree = build({ routes: [
      { ...route, name: "Mismatch", id: "mismatch", pointPlaces: route.points.map(() => ({ floorId: "f-lower", roomId: "r-u-a" })) },
      { ...route, name: "Unknown", id: "unknown", pointPlaces: route.points.map(() => ({ floorId: null, roomId: null })) },
      { ...route, name: "Review", id: "review", needsReconciliation: true },
      { ...route, name: "Vanished", id: "vanished", pointPlaces: route.points.map(() => ({ floorId: "old", roomId: "r-l-a" })) },
    ] });
    const rows = propertyRows(tree, index);
    const runs = (scope?: string, query = "") => visiblePropertyRows(rows, scope ? tree.get(scope) : undefined,
      "infrastructure", propertyTerms(query)).map(row => row.node.label);
    expect(runs()).toEqual(["Mismatch", "Unknown", "Review", "Vanished"]);
    expect(runs("floor:f-lower")).toEqual(["Mismatch"]);
    expect(runs("room:r-u-a")).toEqual([]);
    expect(runs("room:r-l-a")).toEqual([]);
    expect(runs(undefined, "ylakerta")).toEqual([]);
    expect(runs(undefined, "huone")).toEqual([]);
    expect(runs(undefined, "vanished")).toEqual(["Vanished"]);
  });

  it("matches explicit current equipment symbols indoors and outside without guessing from a category", () => {
    const body = { ...placement, isCurrentPlacement: true, placementKind: "body" as const };
    const tree = build({ placements: [
      { ...body, name: "Desk", id: "lamp", symbol: "ceiling_lamp" },
      { ...body, name: "Entry", id: "entry", symbol: "motion_sensor" },
      { ...body, name: "Garden", id: "garden", roomId: null, symbol: "wifi_access_point" },
      { ...body, name: "No symbol", id: "empty", category: "lighting" },
      { ...body, name: "Old", id: "old", isCurrentPlacement: false, symbol: "wall_lamp" },
      { ...body, name: "Bad symbol", id: "bad", symbol: "lamp" },
      { ...body, name: "No flag", id: "unknown", isCurrentPlacement: undefined, symbol: "sensor" },
    ] });
    const rows = propertyRows(tree, index);
    const search = (query: string) => visiblePropertyRows(rows, undefined, "equipment", propertyTerms(query))
      .map(row => row.node.label);
    expect(search("lights huone")).toEqual(["Desk"]);
    expect(search("lamp")).toEqual(["Desk"]);
    expect(search("sensors")).toEqual(["Entry"]);
    expect(search("outside wifi")).toEqual(["Garden"]);
    expect(search("lighting")).toEqual(["Desk"]);
    expect(search("network")).toEqual(["Garden"]);
    expect(search("")).toHaveLength(7);
  });

  it("ranks own names and Finnish aliases before descendants, retains compatibility forms, and matches words across fields", () => {
    const search = (value: string) => visiblePropertyRows(entries, room, null, propertyTerms(value));
    expect(search("ＳÉＮＳＯＲ").map(row => row.node.label)).toEqual(["Sensor", "Sensor shelf", "Water sensor"]);
    expect(search("  huone  a ")[0]?.node).toBe(room);
    expect(search("sensor  lower   huone").map(row => row.node.label)).toEqual(["Water sensor", "Sensor", "Sensor shelf"]);
    expect(search("studio sensor").map(row => row.node.label)).toContain("Water sensor");
    expect(search("room a sensor").map(row => row.node.label)).toContain("Water sensor");
    expect(search("supply").map(row => row.node.label)).toEqual(["Main supply"]);
    expect(visiblePropertyRows(entries, room, "equipment", propertyTerms("SENSOR")).map(row => row.node.label))
      .toEqual(["Water sensor"]);
  });

  it("uses confirmed assignments for scoped equipment and keeps unknown positions discoverable across the property", () => {
    for (const scope of [room, floor, building]) {
      expect(scope).toBeDefined();
      expect(visiblePlaceableRows(unplaced, scope, []).map(row => row.assetId)).toEqual(["spare"]);
    }
    expect(visiblePlaceableRows(unplaced, undefined, []).map(row => row.assetId)).toEqual(["spare", "gauge"]);
    expect(visiblePlaceableRows(unplaced, nodes.get("room:r-l-b"), [])).toEqual([]);
    expect(visiblePlaceableRows(unplaced, nodes.get("room:r-l-b"), propertyTerms("sénsor   huone")))
      .toEqual([{ ...items[0], locationName: "Studio", assignedRoomId: "r-l-a" }]);
    const page = placeablePage(visiblePlaceableRows(unplaced, undefined, []), PLACEMENT_PAGE);
    expect(page.shown[0]?.item.assignedRoomId).toBe("r-l-a");
    expect(page.shown[1]?.item.assignedRoomId).toBeUndefined();
    expect(visiblePlaceableRows(unplaced, room, propertyTerms("gauge studio")).map(row => row.assetId)).toEqual(["gauge"]);
  });
});
