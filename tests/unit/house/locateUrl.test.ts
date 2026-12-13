import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import type CameraControls from "camera-controls";
import { registerEditorActions, registerEditSwitchPrompt } from "@/house/components/edit/confirmSwitch";
import { makeCameraApi } from "@/house/hooks/useCameraApi";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import type { Placement } from "@/house/model/types";
import { createRuntime } from "@/house/runtime";
import { createSceneIndex } from "@/house/scene/SceneIndex";
import { equipmentBox3, roomBox3 } from "@/house/scene/framing";
import { createHouseStore } from "@/house/store/createHouseStore";
import { createMemoryDataApi } from "@/house/store/dataApi";
import { houseUrlNavigation } from "@/house/store/locateUrl";
import { readUrlState } from "@/house/store/urlSync";
import { FIXTURE_DIR, loadManifest } from "./glb";

const index = buildManifestIndex(loadManifest(FIXTURE_DIR));
const pin: Placement = {
  id: "fixture-pin", modelId: index.modelId, equipmentId: "fixture-device", name: "Sensor",
  position: [1, 1, 3], rotationYDeg: 0, mount: { kind: "free", height: 1 }, placementKind: "body", isCurrentPlacement: true,
  floorId: "f-lower", roomId: "r-l-a", surfaceId: null, locationNote: "", photoId: null,
  entityId: null, symbol: null, category: null,
};
const equipment = "?sel=equipment:fixture-pin";
function fixture(initial = equipment) {
  let search = initial;
  const store = createHouseStore();
  const runtime = createRuntime({ store, dataApi: createMemoryDataApi(), base: "" });
  const fit = vi.fn<(box: THREE.Box3) => Promise<void>>().mockResolvedValue(undefined);
  const controls = { camera: new THREE.PerspectiveCamera() as THREE.Camera, fitToBox: fit, rotatePolarTo: vi.fn(), update: vi.fn(), polarAngle: Math.PI / 4 };
  runtime.camera = makeCameraApi({ current: controls as unknown as CameraControls }, runtime, true);
  runtime.index = createSceneIndex(index);
  runtime.manifest = index;
  const notify = vi.fn();
  const setSearch = (s: string) => { search = s; };
  const nav = houseUrlNavigation(runtime, { read: () => search, replace: setSearch, notify });
  store.subscribe(nav.changed);
  const pkg = { modelId: index.modelId, fingerprint: "fixture", index, diagnostics: [], issues: [], missingAssetIds: [], tier0AssetIds: [] };
  store.getState().setPackage(pkg);
  return { store, nav, runtime, pkg, fit, notify, controls, search: () => search, setSearch };
}

describe("incoming House links", () => {
  it("opens directly on the house, keeps subsequent overview moves animated and switches floors atomically", async () => {
    const { runtime, store, controls } = fixture("");
    const setup = { ...controls, setLookAt: vi.fn(), saveState: vi.fn() };
    const camera = makeCameraApi({ current: setup as unknown as CameraControls }, runtime, false);
    await camera.overview({ immediate: true });
    expect(setup.setLookAt.mock.calls[0]?.at(-1)).toBe(false);
    expect(setup.update).toHaveBeenCalledWith(0);
    await camera.overview();
    expect(setup.setLookAt.mock.calls[1]?.at(-1)).toBe(true);
    expect(setup.saveState).toHaveBeenCalledOnce();
    store.getState().setProjection("ortho");
    const changed = vi.fn();
    store.subscribe(changed);
    store.getState().isolateFloor("f-lower", "perspective");
    expect(changed).toHaveBeenCalledOnce();
    expect(store.getState()).toMatchObject({ activeFloorId: "f-lower", projection: "perspective", viewMode: "floor" });
  });

  it("keeps the selection usable without a renderer and frames it when the canvas returns", async () => {
    const { nav, store, fit } = fixture("?sel=room:r-l-a");
    store.setState({ phase: "loading", canvasUnavailable: true });
    await nav.visit("ready");
    expect(store.getState().selection).toEqual({ kind: "room", id: "r-l-a" });
    fit.mockClear();
    store.setState({ phase: "interactive", canvasUnavailable: false });
    await nav.visit("ready");
    expect(fit).toHaveBeenCalledTimes(1);
    await nav.visit("ready");
    expect(fit).toHaveBeenCalledTimes(1);
  });
  it("waits for the shell and the placements, reveals the real body and frames its physical box exactly once", async () => {
    const { nav, store, fit, search } = fixture();
    await nav.visit("loading");
    const s = store.getState();
    s.setLayer("equipment", false);
    s.isolateFloor("f-upper");
    s.setExplode({ enabled: true });
    s.setCut({ enabled: true });
    s.setPhase("interactive");
    await nav.visit("loading");
    expect(search()).toBe(equipment);
    expect(fit).not.toHaveBeenCalled();
    s.setPlacements([pin]);
    await nav.visit("ready");
    await vi.waitFor(() => expect(fit).toHaveBeenCalledTimes(1));
    expect(fit.mock.calls[0]?.[0].equals(equipmentBox3(pin))).toBe(true);
    expect(store.getState()).toMatchObject({ focusSelection: { kind: "equipment", id: pin.id }, layers: { equipment: true },
      activeFloorId: null, wallMode: "contextual", explode: { enabled: false }, cut: { enabled: false } });
    await nav.visit("ready");
    expect(fit).toHaveBeenCalledTimes(1);
    expect(store.getState().placements).toEqual([pin]);
  });

  it("lets a later local choice supersede a pending link and frames a subsequent room link on its requested projection", async () => {
    const { nav, store, runtime, search, setSearch, fit, controls } = fixture();
    store.getState().setPhase("ready");
    await nav.visit("loading");
    runtime.select({ kind: "room", id: "r-l-a" });
    expect(readUrlState(search()).selection).toEqual({ kind: "room", id: "r-l-a" });
    store.getState().setPlacements([pin]);
    await nav.visit("ready");
    expect(fit).not.toHaveBeenCalled();
    setSearch("?sel=room:r-u-a&floor=f-upper&proj=ortho");
    await nav.visit("ready");
    expect(fit).not.toHaveBeenCalled();
    controls.camera = new THREE.OrthographicCamera();
    await vi.waitFor(() => expect(fit.mock.calls[0]?.[0].equals(roomBox3(index, "r-u-a"))).toBe(true));
    expect(store.getState()).toMatchObject({ focusSelection: { kind: "room", id: "r-u-a" }, activeFloorId: "f-upper", projection: "ortho" });
  });

  it("visits floor, building and outdoor element links through the normal focus path", async () => {
    const { nav, store, setSearch, fit } = fixture();
    store.getState().setPhase("ready");
    for (const [kind, id] of [["floor", "f-upper"], ["building", "b-fx"], ["element", "e-l-ext"]]) {
      setSearch(`?sel=${kind}:${id}`);
      await nav.visit("ready");
      expect(store.getState().selection).toEqual({ kind, id });
      expect(fit.mock.lastCall?.[0].isEmpty()).toBe(false);
    }
    expect(fit).toHaveBeenCalledTimes(3);
  });

  it("reopens the exact current secondary marker saved in its shared address", async () => {
    const { nav, store, fit } = fixture("?sel=equipment:access-panel");
    store.getState().setPhase("ready");
    const panel: Placement = { ...pin, id: "access-panel", placementKind: "access_panel", position: [4, 2, 1] };
    store.getState().setPlacements([pin, panel]);
    await nav.visit("ready");
    await vi.waitFor(() => expect(fit.mock.calls[0]?.[0].equals(equipmentBox3(panel))).toBe(true));
    expect(store.getState().focusSelection).toEqual({ kind: "equipment", id: "access-panel" });
  });

  it("leaves an initial bare address alone and returns a mounted workspace to the whole house", async () => {
    const { nav, store, runtime, setSearch } = fixture("");
    const overview = vi.spyOn(runtime.camera!, "overview").mockResolvedValue();
    const s = store.getState();
    s.setPhase("ready");
    s.isolateFloor("f-lower");
    await nav.visit("ready");
    expect(store.getState().activeFloorId).toBe("f-lower");
    expect(overview).not.toHaveBeenCalled();
    setSearch("?sel=room:r-u-a&floor=f-upper");
    await nav.visit("ready");
    expect(store.getState().selection).toEqual({ kind: "room", id: "r-u-a" });
    setSearch("");
    await nav.visit("ready");
    expect(store.getState()).toMatchObject({ selection: null, focusSelection: null, activeFloorId: null, viewMode: "overview" });
    await nav.visit("ready");
    expect(overview).toHaveBeenCalledTimes(1);
  });

  it("reports absent, historic or mismatched placements and keeps a loading failure distinct", async () => {
    for (const [placements, status] of [[[], "ready"], [[{ ...pin, isCurrentPlacement: false }], "ready"],
      [[{ ...pin, modelId: "wrong-model" }], "ready"], [[pin], "failed"]] as const) {
      const { nav, store, notify, fit } = fixture();
      store.getState().setPhase("ready");
      store.getState().setPlacements([...placements]);
      await nav.visit(status);
      expect(store.getState().selection).toBeNull();
      expect(fit).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(status === "failed" ? "Equipment placements could not be loaded." : "This placement is unavailable on the current house map.");
    }
  });

  it("retains a parked draft and restores its actual selection to the address when the member keeps editing", async () => {
    const { nav, store, runtime, search, setSearch, fit } = fixture("?sel=room:r-l-a");
    store.getState().setPhase("ready");
    await nav.visit("ready");
    await vi.waitFor(() => expect(fit).toHaveBeenCalledTimes(1));
    store.getState().setFurnishingsEditing(true);
    const discard = vi.fn();
    registerEditorActions(runtime, "furniture", { save: async () => true, discard });
    const prompt = vi.fn(async () => "keep" as const);
    registerEditSwitchPrompt(runtime, prompt);
    setSearch(equipment);
    store.getState().setPlacements([pin]);
    await nav.visit("ready");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(discard).not.toHaveBeenCalled();
    expect(store.getState().furnishingsEditing).toBe(true);
    expect(readUrlState(search()).selection).toEqual({ kind: "room", id: "r-l-a" });
    expect(fit).toHaveBeenCalledTimes(1);
  });
});
