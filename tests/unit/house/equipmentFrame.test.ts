import { describe, expect, it, vi } from "vitest";
import type CameraControls from "camera-controls";
import * as THREE from "three";
import { framePlacedEquipment } from "@/house/components/equipmentFrame";
import { preparePhoneLocation } from "@/house/components/phone/LocateSheet";
import { registerEditorActions, registerEditSwitchPrompt } from "@/house/components/edit/confirmSwitch";
import { createRuntime, type CameraApi } from "@/house/runtime";
import { makeCameraApi } from "@/house/hooks/useCameraApi";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import { createHouseStore } from "@/house/store/createHouseStore";
import { createMemoryDataApi } from "@/house/store/dataApi";
import { houseUrlNavigation } from "@/house/store/locateUrl";
import { equipmentBox3 } from "@/house/scene/framing";
import type { Placement } from "@/house/model/types";
import { FIXTURE_DIR, loadManifest } from "./glb";

function workspace(symbol: string | null = "wall_lamp") {
  const store = createHouseStore();
  const index = buildManifestIndex(loadManifest(FIXTURE_DIR));
  const unit: Placement = {
    id: "position", equipmentId: "unit", modelId: index.modelId, isCurrentPlacement: true,
    name: "Synthetic", position: [1, 2, 1], rotationYDeg: 0, mount: { kind: "free", height: 2 },
    floorId: "f-upper", roomId: null, surfaceId: null, locationNote: "", photoId: null,
    entityId: null, symbol, category: null,
  };
  store.setState({ modelId: index.modelId, index, fingerprint: "fixture", placements: [unit] });
  store.getState().setLayer("equipment", false);
  store.getState().setLayer("trees", false);
  const runtime = createRuntime({ store, dataApi: createMemoryDataApi(), base: "/fixture" });
  runtime.manifest = index;
  const inspect = vi.fn();
  const clear = vi.fn();
  const frames: string[] = [];
  runtime.camera = { frameSelection: async () => {
    const { layers } = store.getState();
    if (layers.equipment) frames.push("equipment");
    if (layers.trees) frames.push("trees");
  } } as CameraApi;
  const frame = () => framePlacedEquipment(runtime, unit.id, { beforeSelect: clear, onInspect: inspect });
  return { runtime, unit, store, frames, frame, clear, inspect };
}

function eaveFixture() {
  const setup = workspace("downlight");
  const { runtime, store, unit } = setup;
  const surfaceId = "s-e-roof-fx-under";
  const eave: Placement = {
    ...unit, surfaceId, mount: { kind: "ceiling", surfaceId, height: 0.1, offset: 0 },
  };
  store.setState({ placements: [eave] });
  // SceneRoot opens the shell before framing automatically focused selections.
  const select = runtime.select;
  runtime.select = (selection, options) => {
    const state = store.getState();
    if (selection && (options?.focus || options?.frame) && !state.wallModeExplicit)
      state.setWallMode("contextual", false);
    select(selection, options);
  };
  return { ...setup, eave };
}

describe("equipment frame actions", () => {
  it.each(["tree", "wall_lamp", null])("reveals only the needed layer for %s", async symbol => {
    const { runtime, store, unit, frames, frame, inspect } = workspace(symbol);
    runtime.select({ kind: "equipment", id: unit.id });
    expect(store.getState().layers).toMatchObject({ equipment: false, trees: false });
    expect(frames).toEqual([]);
    await frame();
    expect(frames).toEqual([symbol === "tree" ? "trees" : "equipment"]);
    expect(store.getState().focusSelection).toEqual({ kind: "equipment", id: unit.id });
    expect(inspect).toHaveBeenCalledOnce();
  });

  it.each(["overview", "isolated", "manual"] as const)("keeps the eave visible when framing from %s", async mode => {
    const { store, eave, frame, frames } = eaveFixture();
    if (mode === "isolated") store.getState().isolateFloor("f-lower", "ortho");
    if (mode === "manual") store.getState().setWallMode("cut");
    store.getState().setExplode({ enabled: true, gap: 2 });
    const before = store.getState();
    await frame();
    const selected = { kind: "equipment", id: eave.id };
    expect(store.getState()).toMatchObject({
      layers: { ...before.layers, equipment: true }, placements: [eave],
      selection: selected, focusSelection: selected, roofVisible: true,
      ceilingsVisible: before.ceilingsVisible, projection: before.projection, explode: before.explode,
      activeFloorId: null, wallModeExplicit: before.wallModeExplicit, wallMode: before.wallMode,
    });
    expect(frames).toEqual(["equipment"]);
  });

  it.each(["unavailable", "unmounted"])("only inspects the fixture with the canvas %s", async status => {
    const { runtime, store, frame, frames, eave, inspect } = eaveFixture();
    store.getState().isolateFloor("f-lower", "ortho");
    if (status === "unavailable") store.setState({ canvasUnavailable: true });
    else runtime.camera = null;
    const before = store.getState();
    expect(preparePhoneLocation(runtime, eave)).toBeNull();
    await frame();
    expect(store.getState()).toMatchObject({
      selection: { kind: "equipment", id: eave.id }, focusSelection: null, layers: before.layers,
      activeFloorId: "f-lower", viewMode: "floor", projection: "ortho", roofVisible: false,
    });
    expect(frames).toEqual([]);
    expect(inspect).toHaveBeenCalledOnce();
  });

  it("keeps a high indoor marker above the default phone section visible when locating it", () => {
    const { runtime, store, unit } = workspace("ceiling_lamp");
    const light: Placement = { ...unit, roomId: "r-l-a", floorId: "f-lower", position: [1, 2.4, 1] };
    store.setState({ placements: [light] });
    expect(preparePhoneLocation(runtime, light)).toBe("plan");
    expect(store.getState().cut.y).toBeGreaterThan(light.position[1]);
    expect(store.getState().viewMode).toBe("plan");
  });

  it("adjusts a blocking section on explicit indoor framing, never on simple inspection", async () => {
    const { runtime, store, unit, frame } = workspace();
    const cut = { enabled: true, y: 1.6, vertical: { axis: "z", sign: -1, v: 2 } } as const;
    store.getState().setCut(cut);
    runtime.select({ kind: "equipment", id: unit.id });
    expect(store.getState().cut).toEqual(cut);
    await frame();
    expect(store.getState().cut.y).toBeGreaterThan(unit.position[1]);
    expect(store.getState().cut.vertical).toBeNull();
  });

  it("uses the phone plan indoors, then reveals a roof fixture above that cut in 3D", () => {
    const { runtime, store, eave, unit, frames } = eaveFixture();
    const indoor: Placement = { ...unit, id: "inside", roomId: "r-l-a", floorId: "f-lower", position: [1, 1, 1] };
    store.setState({ placements: [indoor, eave] });
    expect(preparePhoneLocation(runtime, indoor)).toBe("plan");
    const plan = store.getState();
    expect(plan).toMatchObject({
      viewMode: "plan", activeFloorId: "f-lower", projection: "ortho", roofVisible: false,
      ceilingsVisible: false, cut: { enabled: true, y: 1.6, vertical: null },
      explode: { enabled: false, gap: 0 }, layers: { equipment: true, trees: false },
    });
    runtime.select({ kind: "equipment", id: eave.id });
    expect(store.getState().cut).toEqual(plan.cut);
    expect(store.getState().roofVisible).toBe(false);
    expect(preparePhoneLocation(runtime, eave)).toBe("roof");
    expect(store.getState()).toMatchObject({
      viewMode: "overview", activeFloorId: null, projection: "perspective", roofVisible: true,
      ceilingsVisible: false, cut: { enabled: true }, layers: plan.layers,
    });
    expect(store.getState().cut.y).toBeGreaterThan(eave.position[1]);
    expect(frames).toEqual(["equipment"]);
  });

  it("preserves compatible cuts and clears just the side cut hiding a roof fixture", async () => {
    const { store, frame } = eaveFixture();
    const cut = { enabled: true, y: 4, vertical: { axis: "x", sign: 1, v: 2 } } as const;
    store.getState().setCut(cut);
    await frame();
    expect(store.getState().cut).toEqual(cut);
    store.getState().setCut({ vertical: { axis: "z", sign: -1, v: 2 } });
    await frame();
    expect(store.getState().cut).toEqual({ ...cut, vertical: null });
  });

  it("defers an incoming eave link's view changes until the canvas returns, then frames once", async () => {
    const { runtime, store, frames, eave } = eaveFixture();
    store.getState().isolateFloor("f-lower", "ortho");
    store.setState({ phase: "loading", canvasUnavailable: true });
    const navigation = houseUrlNavigation(runtime, {
      read: () => "?sel=equipment:" + eave.id, replace: vi.fn(), notify: vi.fn(),
    });
    await navigation.visit("ready");
    expect(store.getState()).toMatchObject({
      selection: { kind: "equipment", id: eave.id }, layers: { equipment: false },
      activeFloorId: "f-lower", projection: "ortho", roofVisible: false,
    });
    expect(frames).toEqual([]);
    store.setState({ phase: "ready", canvasUnavailable: false });
    await navigation.visit("ready");
    await navigation.visit("ready");
    expect(store.getState()).toMatchObject({ roofVisible: true, layers: { equipment: true } });
    expect(frames).toEqual(["equipment"]);
  });

  it.each(["keep", "revision", "removed", "other", "stale"])("rechecks after the editor prompt (%s)", async action => {
    const { runtime, unit, store, frames, frame, clear, inspect } = workspace();
    store.setState({ furnishingsEditing: true });
    registerEditSwitchPrompt(runtime, async () => action === "keep" ? "keep" : "discard");
    registerEditorActions(runtime, "furniture", {
      save: async () => false,
      discard() {
        store.setState({ furnishingsEditing: false });
        if (action === "revision") store.setState({ fingerprint: "next" });
        if (action === "removed") store.setState({ placements: [] });
        if (action === "other") store.setState({ placements: [{ ...unit, equipmentId: "other" }] });
        if (action === "stale") store.setState({ placements: [{ ...unit, isCurrentPlacement: false }] });
      },
    });
    await frame();
    expect(frames).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(store.getState().layers.equipment).toBe(false);
  });

  it("uses the displayed marker height without moving physical coordinates", async () => {
    const { runtime, unit } = workspace();
    const fitToBox = vi.fn();
    const controls = { rotatePolarTo: vi.fn(), update: vi.fn(), fitToBox } as unknown as CameraControls;
    const api = makeCameraApi({ current: controls }, runtime, true);
    const original = equipmentBox3(unit);
    runtime.offsets.set(unit.floorId, 2.5);
    await api.frameEquipment(unit.id);
    expect(fitToBox.mock.calls[0]?.[0]).toEqual(original.clone().translate(new THREE.Vector3(0, 2.5, 0)));
    runtime.offsets.clear();
    await api.frameEquipment(unit.id);
    expect(fitToBox.mock.calls[1]?.[0]).toEqual(original);
    expect(unit.position).toEqual([1, 2, 1]);
  });

  it("frames an exploded eave at the roof offset instead of the floor offset", async () => {
    const { runtime, eave } = eaveFixture();
    const fitToBox = vi.fn();
    const controls = { rotatePolarTo: vi.fn(), update: vi.fn(), fitToBox } as unknown as CameraControls;
    const api = makeCameraApi({ current: controls }, runtime, true);
    runtime.offsets.set(eave.floorId, 2.5);
    runtime.offsets.set("roof:b-fx", 5);
    await api.frameEquipment(eave.id);
    expect(fitToBox.mock.calls[0]?.[0]).toEqual(equipmentBox3(eave).translate(new THREE.Vector3(0, 5, 0)));
    expect(eave.position).toEqual([1, 2, 1]);
  });
});
