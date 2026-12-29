import { describe, expect, it, vi } from "vitest";
import { registerEditorActions, registerEditSwitchPrompt } from "@/house/components/edit/confirmSwitch";
import { requestCatalogPlacement, startPlacement } from "@/house/components/edit/startPlacement";
import { makeCameraApi } from "@/house/hooks/useCameraApi";
import { buildManifestIndex, roomAt } from "@/house/model/manifestIndex";
import { computeVisibility, isGroupVisible } from "@/house/model/visibilityPlan";
import { createRuntime } from "@/house/runtime";
import { createSceneIndex } from "@/house/scene/SceneIndex";
import { createHouseStore } from "@/house/store/createHouseStore";
import { createMemoryDataApi } from "@/house/store/dataApi";
import { FIXTURE_DIR, loadManifest } from "./glb";

const manifest = loadManifest(FIXTURE_DIR);
const unit = { assetId: "probe", name: "Spare probe", category: "other", status: "installed", locationName: "Studio" };
const assignment = { assetId: unit.assetId, name: unit.name, roomId: "r-l-a" };
const previous = { kind: "room" as const, id: "r-u-a" };

function workspace() {
  const store = createHouseStore();
  const index = buildManifestIndex(manifest);
  const fingerprint = "fixture";
  store.setState({
    modelId: index.modelId, fingerprint, index, roomEquipmentLoad: { fingerprint, status: "ready" },
    selection: previous, activeFloorId: "f-upper", placeable: [unit], roomAssignments: [assignment],
  });
  store.getState().setLayer("equipment", false);
  store.getState().setLayer("trees", false);
  const runtime = createRuntime({ store, dataApi: createMemoryDataApi(), base: "/fixture" });
  runtime.camera = makeCameraApi({ current: null }, runtime, true);
  runtime.index = createSceneIndex(index);
  return { runtime, store, index };
}

describe("placing existing equipment", () => {
  it("uses the reviewed room despite a selection on another floor, revealing only the equipment layer", async () => {
    const { runtime, store, index } = workspace();
    const frame = vi.spyOn(runtime.camera!, "frameRoom");
    const save = vi.spyOn(runtime.dataApi, "savePlacement");
    const { point } = index.roomAnchors.get(assignment.roomId)!;
    const floor = index.rooms.get(assignment.roomId)!.floorElevation;
    await expect(requestCatalogPlacement(runtime, unit, assignment.roomId)).resolves.toBe(true);
    expect(store.getState()).toMatchObject({
      selection: previous, layers: { equipment: true, trees: false }, placements: [], placeable: [unit],
      editing: {
        placementId: null, equipmentId: unit.assetId, physical: [point[0], floor, point[2]],
        roomId: assignment.roomId, floorId: "f-lower", dirty: false,
      },
    });
    expect(save).not.toHaveBeenCalled();
    expect(frame).not.toHaveBeenCalled();
  });

  it("reveals an upstairs draft hidden when editing removes focus, preserving the plan and projection", async () => {
    const { runtime, store, index } = workspace();
    const frame = vi.spyOn(runtime.camera!, "frameRoom");
    const upstairs = { ...assignment, roomId: previous.id };
    store.getState().isolateFloor("f-lower", "ortho");
    store.setState({ viewMode: "plan", roomAssignments: [upstairs], selection: previous, focusSelection: previous });
    store.getState().setCut({ enabled: true, y: 1.6 });
    const layers = store.getState().layers;
    // As in useSceneSync, editing disables focus and restores manual floor isolation.
    const scene = runtime.index!;
    store.subscribe(state => {
      if (!state.editing) return;
      const plan = computeVisibility(index, { ...state, inventory: [] });
      if (isGroupVisible(index, plan, "f-upper", state)) scene.hiddenGroups.delete("f-upper");
      else scene.hiddenGroups.add("f-upper");
    });
    await expect(requestCatalogPlacement(runtime, unit, upstairs.roomId)).resolves.toBe(true);
    expect(scene.hiddenGroups.has("f-upper")).toBe(false);
    expect(store.getState().cut.y).toBeGreaterThan(store.getState().editing!.physical[1]);
    expect(store.getState()).toMatchObject({
      activeFloorId: "f-upper", viewMode: "plan", projection: "ortho", roofVisible: false,
      selection: previous, focusSelection: null, layers: { ...layers, equipment: true },
      editing: { floorId: "f-upper", roomId: upstairs.roomId, dirty: false },
    });
    expect(frame).toHaveBeenCalledExactlyOnceWith(upstairs.roomId);
  });

  it("removes a blocking side cut even on an already visible floor", async () => {
    const { runtime, store, index } = workspace();
    const x = index.roomAnchors.get(assignment.roomId)!.point[0];
    store.getState().setCut({ enabled: true, y: 4, vertical: { axis: "x", sign: 1, v: x - 1 } });
    await expect(requestCatalogPlacement(runtime, unit, assignment.roomId)).resolves.toBe(true);
    expect(store.getState().cut).toEqual({ enabled: true, y: 4, vertical: null });
  });

  it("keeps numeric placement available without changing the hidden canvas", async () => {
    const { runtime, store } = workspace();
    const frame = vi.spyOn(runtime.camera!, "frameRoom");
    const upstairs = { ...assignment, roomId: previous.id };
    store.getState().isolateFloor("f-lower");
    store.setState({ canvasUnavailable: true, roomAssignments: [upstairs] });
    runtime.index!.hiddenGroups.add("f-upper");
    await expect(requestCatalogPlacement(runtime, unit, upstairs.roomId)).resolves.toBe(true);
    expect(store.getState()).toMatchObject({
      editing: { floorId: "f-upper", roomId: upstairs.roomId }, activeFloorId: "f-lower",
      layers: { equipment: false }, selection: { kind: "floor", id: "f-lower" },
    });
    expect(frame).not.toHaveBeenCalled();
  });

  it("uses an interior anchor for an L-shaped room and a location-only assignment", async () => {
    const { runtime, store } = workspace();
    const copy = structuredClone(manifest);
    const room = copy.rooms.find(entry => entry.id === assignment.roomId)!;
    room.footprint.outer = [[0, 0], [4, 0], [4, 1], [1, 1], [1, 4], [0, 4]];
    room.footprint.holes = [];
    room.floorElevation = 0.125;
    const index = buildManifestIndex(copy);
    store.setState({ index, roomAssignments: [{ ...assignment, sourcePlacementId: "position-free" }] });
    await expect(requestCatalogPlacement(runtime, unit)).resolves.toBe(true);
    const [x, y, z] = store.getState().editing!.physical;
    expect(roomAt(index, room.floorId, x, z)).toBe(room.id);
    expect(y).toBe(room.floorElevation);
  });

  it("never infers an assignment from a display name and keeps new-equipment placement independent", async () => {
    const { runtime, store } = workspace();
    store.setState({ roomAssignments: [] });
    await expect(requestCatalogPlacement(runtime, unit, null)).resolves.toBe(true);
    expect(store.getState().editing).toMatchObject({ floorId: "f-upper", roomId: previous.id });
    store.getState().cancelEdit();
    store.setState({ roomAssignments: [assignment] });
    expect(startPlacement(runtime, { ...unit, assetId: "new" })).toBe(true);
    expect(store.getState().editing).toMatchObject({ equipmentId: "new", floorId: "f-upper", roomId: previous.id });
  });

  it("does not interrupt a current edit when the reviewed room has already changed", async () => {
    const { runtime, store } = workspace();
    const prompt = vi.fn(async () => "keep" as const);
    registerEditSwitchPrompt(runtime, prompt);
    registerEditorActions(runtime, "furniture", { save: async () => false, discard: vi.fn() });
    store.setState({ furnishingsEditing: true });
    await expect(requestCatalogPlacement(runtime, unit, "r-l-b")).resolves.toBe(false);
    expect(prompt).not.toHaveBeenCalled();
    expect(store.getState().furnishingsEditing).toBe(true);
  });

  it.each(["keep", "revision", "assignment", "source", "removed", "positioned", "partial", "renamed"])(
    "checks placeability again after switching editors (%s)", async change => {
      const { runtime, store, index } = workspace();
      store.setState({ furnishingsEditing: true });
      registerEditSwitchPrompt(runtime, async () => change === "keep" ? "keep" : "discard");
      registerEditorActions(runtime, "furniture", {
        save: async () => false,
        discard() {
          store.setState({ furnishingsEditing: false });
          if (change === "revision") store.setState({ fingerprint: "new-model" });
          if (change === "assignment") store.setState({ roomAssignments: [{ ...assignment, roomId: "r-l-b" }] });
          if (change === "source") store.setState({ roomAssignments: [{ ...assignment, sourcePlacementId: "other" }] });
          if (change === "removed") store.setState({ placeable: [] });
          if (change === "partial") store.setState({ roomEquipmentLoad: { fingerprint: "fixture", status: "partial" } });
          if (change === "renamed") store.setState({ placeable: [{ ...unit, name: "Renamed" }] });
          if (change === "positioned") store.setState({ placements: [{
            id: "added", modelId: index.modelId, equipmentId: unit.assetId, name: unit.name,
            position: [1, 0, 1], rotationYDeg: 0, mount: { kind: "floor", height: 0 },
            floorId: "f-lower", roomId: assignment.roomId, surfaceId: null,
            locationNote: "", photoId: null, entityId: null, symbol: null, category: unit.category,
          }] });
        },
      });
      await expect(requestCatalogPlacement(runtime, unit, assignment.roomId)).resolves.toBe(false);
      expect(store.getState()).toMatchObject({
        selection: previous, layers: { equipment: false }, editing: null, furnishingsEditing: change === "keep",
      });
    },
  );
});
