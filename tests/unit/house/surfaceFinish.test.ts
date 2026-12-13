import { describe, expect, it } from "vitest";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import { ManifestSchema } from "@/house/model/schema";
import { automaticFinish, defaultFinish } from "@/house/model/surfaceFinish";
import type { Surface } from "@/house/model/types";
import { createHouseStore } from "@/house/store/createHouseStore";
import { createMemoryDataApi, createResilientDataApi, createRestDataApi } from "@/house/store/dataApi";
import raw from "../../fixtures/model/house-model/model.json";

const index = buildManifestIndex(ManifestSchema.parse(raw));
const floor = index.surfaces.get("s-r-l-a-floor")!;
const wall = index.surfaces.get("s-w-l-ab--r-l-a")!;
const room = index.rooms.get(floor.roomId!)!;

describe("automatic surface finishes", () => {
  it("uses pine on dry-room floors and determines wet-room tile from Finnish aliases", () => {
    expect(automaticFinish(floor, index).kind).toBe("pine");
    expect(automaticFinish({ ...floor, materialHint: "ceramic" }, index).kind).toBe("tile");
    expect(automaticFinish({ ...wall, material: "kaakeli" }, index).kind).toBe("tile");
    expect(automaticFinish(wall, index).kind).toBe("paint");

    const withWetAlias = { ...index, rooms: new Map(index.rooms).set(room.id, {
      ...room, aliases: ["Alakerran pesuhuone"],
    }) };
    expect(automaticFinish(floor, withWetAlias).kind).toBe("tile");
    expect(automaticFinish(wall, withWetAlias).kind).toBe("tile");
  });

  it("selects dark grout from a floor or wall's explicit material hint", () => {
    const materialHint = "ceramic tile, dark grey grout";
    expect(automaticFinish({ ...floor, materialHint }, index)).toEqual(defaultFinish("tile-dark-grout"));
    expect(automaticFinish({ ...wall, materialHint: "tile-dark-grout" }, index).kind).toBe("tile-dark-grout");
    expect(automaticFinish({ ...floor, materialHint, kind: "ceiling" }, index).kind).toBe("paint");
    expect(automaticFinish({ ...floor, materialHint: "matte ceramic tile" }, index).kind).toBe("tile");
  });

  it("honours an explicit pine hint on stair and railing faces while preserving unhinted stairs and scans", () => {
    const tread: Surface = { ...floor, kind: "other", roomId: undefined, role: undefined };
    const rail: Surface = { ...tread, role: "railing" };
    const scan = index.manifest.surfaces.find((surface) => surface.role === "scan")!;
    expect(automaticFinish({ ...tread, materialHint: "pine" }, index)).toEqual(defaultFinish("pine"));
    expect(automaticFinish({ ...rail, materialHint: "pine" }, index).kind).toBe("pine");
    expect(automaticFinish(tread, index).kind).toBe("plain");
    expect(automaticFinish({ ...tread, role: "outdoor-stair", material: "painted wood" }, index).kind).toBe("plain");
    expect(automaticFinish({ ...scan, kind: "other", materialHint: "pine" }, index).kind).toBe("plain");
    expect(automaticFinish({ ...scan, kind: "floor", materialHint: "tile-dark-grout" }, index).kind).toBe("plain");
  });

  it("uses exterior hints for facade faces, preserving reveals, interior faces, and scans", () => {
    const exterior = index.manifest.surfaces.find((surface) =>
      surface.role === "exterior"
      && index.elements.get(surface.elementId ?? "")?.properties?.material === "brick leaf + timber frame",
    )!;
    const interior: Surface = { ...exterior, roomId: room.id, role: undefined, kind: "wall" };
    const reveal: Surface = { ...exterior, roomId: room.id, role: "reveal", kind: "other" };
    const scan = index.manifest.surfaces.find((surface) => surface.role === "scan")!;
    expect(automaticFinish(exterior, index).kind).toBe("brick");
    expect(automaticFinish(interior, index).kind).toBe("paint");
    expect(automaticFinish(reveal, index).kind).toBe("plain");
    expect(automaticFinish(scan, index).kind).toBe("plain");
  });
});

describe("editable surface appearance", () => {
  it("preserves edits made while initial values and acknowledgements are in flight", () => {
    const store = createHouseStore();
    const actions = store.getState();
    const surfaceId = floor.id;
    const painted = "#112233";
    const savedFinish = defaultFinish("pine");
    const laterFinish = { ...defaultFinish("tile-dark-grout"), rotationDeg: 36 };
    actions.setOverride(surfaceId, painted);
    actions.hydrateAppearance({ overrides: { [surfaceId]: "#222222" }, finishes: { [surfaceId]: savedFinish } });
    expect(store.getState().overrides[surfaceId]).toBe(painted);
    expect(store.getState().finishes[surfaceId]).toEqual(savedFinish);

    const sent = store.getState().dirty;
    actions.setFinish(surfaceId, laterFinish);
    actions.hydrateAppearance({ overrides: { [surfaceId]: painted }, finishes: { [surfaceId]: savedFinish } }, sent);
    expect(store.getState().dirty).toEqual([{ surfaceId, finish: laterFinish }]);
    expect(store.getState().finishes[surfaceId]).toEqual(laterFinish);

    const sentFinish = store.getState().dirty;
    actions.clearFinish(surfaceId);
    actions.hydrateAppearance({ overrides: { [surfaceId]: painted }, finishes: { [surfaceId]: laterFinish } }, sentFinish);
    expect(store.getState().dirty).toEqual([{ surfaceId, finish: null }]);
    expect(store.getState().overrides[surfaceId]).toBe(painted);
    expect(store.getState().finishes).toEqual({});
  });

  it("keeps unavailable server saves within their session and model revision", async () => {
    const fetchImpl: typeof fetch = async () => { throw new TypeError("fetch failed"); };
    const api = createResilientDataApi(createRestDataApi({ fetchImpl }), createMemoryDataApi());
    const finish = defaultFinish("tile");
    const saved = await api.saveColorOverrides(index.modelId, "first", [{ surfaceId: floor.id, finish }]);
    expect(saved).toEqual({ overrides: {}, finishes: { [floor.id]: finish }, sessionOnly: true });
    expect(await api.listColorOverrides(index.modelId, "first")).toMatchObject({ finishes: { [floor.id]: finish } });
    expect(await api.listColorOverrides(index.modelId, "second")).toMatchObject({ finishes: {} });
  });
});
