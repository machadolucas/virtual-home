import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import type CameraControls from "camera-controls";
import { registerEditorActions, registerEditSwitchPrompt } from "@/house/components/edit/confirmSwitch";
import { makeCameraApi } from "@/house/hooks/useCameraApi";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import { isRouteVisible } from "@/house/model/routeVisibility";
import type { Placement, Route } from "@/house/model/types";
import { createRuntime } from "@/house/runtime";
import { createSceneIndex } from "@/house/scene/SceneIndex";
import { equipmentBox3, roomBox3, routeBox3 } from "@/house/scene/framing";
import { createHouseStore } from "@/house/store/createHouseStore";
import { createMemoryDataApi } from "@/house/store/dataApi";
import { loadHouseRoutes } from "@/house/store/infraCatalog";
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
const cable: Route = {
  id: "fixture-cable", modelId: index.modelId, name: "Planned cable", kind: "cable", system: "network",
  points: [[1, 0.3, 1], [3, 0.3, 1]], segments: [{ floorId: "f-lower", roomId: "r-l-a" }],
  certainty: "inferred", lifecycle: "planned", endpoints: [], photoIds: [],
};
const routeLink = "?sel=route:fixture-cable";
const catalog = { modelId: index.modelId, fingerprint: "fixture", status: "ready" } as const;

function fixture(initial = equipment) {
  let search = initial;
  const store = createHouseStore();
  const runtime = createRuntime({ store, dataApi: createMemoryDataApi(), base: "" });
  const fit = vi.fn<(box: THREE.Box3) => Promise<void>>().mockResolvedValue(undefined);
  const controls = { camera: new THREE.PerspectiveCamera() as THREE.Camera, fitToBox: fit, rotatePolarTo: vi.fn(), update: vi.fn(), polarAngle: Math.PI / 4 };
  runtime.camera = makeCameraApi({ current: controls as unknown as CameraControls }, runtime, true);
  runtime.index = createSceneIndex(index);
  runtime.manifest = index;
  const notify = vi.fn<Parameters<typeof houseUrlNavigation>[1]["notify"]>();
  const setSearch = (s: string) => { search = s; };
  const nav = houseUrlNavigation(runtime, { read: () => search, replace: setSearch, notify });
  store.subscribe(nav.changed);
  const pkg = { modelId: index.modelId, fingerprint: "fixture", index, diagnostics: [], issues: [], missingAssetIds: [], tier0AssetIds: [] };
  store.getState().setPackage(pkg);
  return { store, nav, runtime, pkg, fit, notify, controls, search: () => search, setSearch };
}

describe("incoming House links", () => {
  it("waits for the matching route catalog and reveals just the switches needed for a planned run", async () => {
    const { nav, store, fit, notify, search } = fixture(routeLink);
    const state = store.getState();
    state.isolateFloor("f-upper");
    state.setCut({ enabled: true });
    state.setExplode({ enabled: true });
    state.setInfrastructureVisible(false);
    state.toggleSystem("network");
    state.toggleSystem("water");
    state.setLayer("equipment", false);
    state.setActiveRoutesOnly(true);
    state.setRenovationDate("2025-01-01");
    state.setPhase("interactive");
    state.setRoutes([cable]);
    for (const load of [null, { ...catalog, modelId: "other" }, { ...catalog, fingerprint: "old" },
      { ...catalog, status: "loading" }] as const) {
      store.setState({ routeCatalogLoad: load });
      await nav.visit("ready");
      expect(search()).toBe(routeLink);
      expect(fit).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    }
    const before = store.getState();
    store.setState({ routeCatalogLoad: catalog });
    await nav.visit("loading");
    await nav.visit("ready");
    const after = store.getState();
    expect(isRouteVisible(cable, after)).toBe(true);
    expect(after).toMatchObject({
      focusSelection: { kind: "route", id: cable.id }, activeFloorId: null, wallMode: "contextual",
      cut: { enabled: false }, explode: { enabled: false }, activeRoutesOnly: false, renovationDate: null,
    });
    expect(after.layers).toEqual({ ...before.layers, routes: true });
    expect(after.visibleRouteKinds).toEqual({ ...before.visibleRouteKinds, cable: true });
    expect(after.visibleSystems).toEqual({ ...before.visibleSystems, network: true });
    expect(after.routes).toBe(before.routes);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Active pipes and ducts only.*renovation date/), { tone: "info" });
    expect(fit).toHaveBeenCalledTimes(1);
    expect(fit.mock.calls[0]?.[0].equals(routeBox3(cable))).toBe(true);
  });

  it("keeps compatible filters and the requested view, then frames once when the canvas returns", async () => {
    const { nav, store, controls, fit, notify } = fixture(routeLink + "&floor=f-lower&view=plan&proj=ortho");
    const pipe: Route = { ...cable, lifecycle: "installed", kind: "pipe", system: "water", flowState: "active" };
    store.setState({ phase: "loading", canvasUnavailable: true, routes: [pipe], routeCatalogLoad: catalog,
      activeRoutesOnly: true, renovationDate: "2025-01-01" });
    await nav.visit("loading");
    expect(store.getState()).toMatchObject({
      selection: { kind: "route", id: pipe.id }, activeFloorId: "f-lower", viewMode: "plan", projection: "ortho",
      activeRoutesOnly: true, renovationDate: "2025-01-01",
    });
    expect(fit).not.toHaveBeenCalled();
    controls.camera = new THREE.OrthographicCamera();
    store.setState({ phase: "ready", canvasUnavailable: false });
    await nav.visit("ready");
    await nav.visit("ready");
    expect(fit).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it("offers one retry per failed lookup and opens the pending link after recovery", async () => {
    const { nav, store, runtime, notify, fit } = fixture(routeLink);
    store.getState().setPhase("ready");
    const list = vi.spyOn(runtime.dataApi, "listRoutes").mockRejectedValueOnce(new Error("Timeout")).mockResolvedValue([cable]);
    await loadHouseRoutes(runtime);
    await nav.visit("ready");
    await nav.visit("ready");
    expect(fit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledExactlyOnceWith("Infrastructure routes could not be loaded.", { retry: expect.any(Function) });
    notify.mock.calls[0]?.[1]?.retry?.();
    await vi.waitFor(() => expect(store.getState().routeCatalogLoad?.status).toBe("ready"));
    await nav.visit("ready");
    expect(list).toHaveBeenCalledTimes(2);
    expect(fit).toHaveBeenCalledTimes(1);
    expect(store.getState().selection).toEqual({ kind: "route", id: cable.id });
  });

  it("never overwrites a newer local pick when the route catalog arrives", async () => {
    const { nav, store, runtime, fit, search } = fixture(routeLink);
    store.setState({ phase: "ready", routeCatalogLoad: { ...catalog, status: "loading" } });
    await nav.visit("ready");
    runtime.select({ kind: "room", id: "r-l-a" });
    store.setState({ routes: [cable], routeCatalogLoad: catalog });
    await nav.visit("ready");
    expect(readUrlState(search()).selection).toEqual({ kind: "room", id: "r-l-a" });
    expect(store.getState().selection).toEqual({ kind: "room", id: "r-l-a" });
    expect(fit).not.toHaveBeenCalled();
  });

  it("rechecks the model after an edit prompt and waits for the replacement catalog", async () => {
    const { nav, store, runtime, pkg, fit, notify } = fixture(routeLink);
    store.setState({ phase: "ready", routes: [cable], routeCatalogLoad: catalog, furnishingsEditing: true });
    registerEditorActions(runtime, "furniture", {
      save: async () => true, discard: () => store.getState().setFurnishingsEditing(false),
    });
    registerEditSwitchPrompt(runtime, async () => {
      store.getState().setPackage({ ...pkg, fingerprint: "replacement" });
      await nav.visit("ready");
      return "discard" as const;
    });
    await nav.visit("ready");
    expect(fit).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    const replacement: Route = { ...cable, points: [[2, 1, 1], [4, 1, 1]] };
    store.setState({ routes: [replacement], routeCatalogLoad: { ...catalog, fingerprint: "replacement" } });
    await nav.visit("ready");
    expect(fit.mock.calls[0]?.[0].equals(routeBox3(replacement))).toBe(true);
  });

  it("reports missing, invalid, stale or removed runs without changing visibility or framing", async () => {
    const cases: Route[][] = [[], [{ ...cable, modelId: "other" }], [{ ...cable, needsReconciliation: true }],
      [{ ...cable, lifecycle: "removed" }], [{ ...cable, removedAt: "2025-01-01" }],
      [{ ...cable, points: [[1, 1, 1]] }], [{ ...cable, points: [[1, 1, 1], [NaN, 1, 1]] }]];
    for (const routes of cases) {
      const { nav, store, fit, notify } = fixture(routeLink);
      store.getState().setInfrastructureVisible(false);
      store.setState({ phase: "ready", routes, routeCatalogLoad: catalog, activeRoutesOnly: true });
      await nav.visit("ready");
      await nav.visit("ready");
      expect(store.getState()).toMatchObject({ selection: null, layers: { routes: false }, activeRoutesOnly: true });
      expect(notify).toHaveBeenCalledExactlyOnceWith("This route is unavailable on the current house map.");
      expect(fit).not.toHaveBeenCalled();
    }
  });

  it("does not ask to discard work to visit a missing route", async () => {
    const { nav, store, runtime, notify, fit, search } = fixture("?sel=route:missing");
    const prompt = vi.fn(async () => "discard" as const);
    const discard = vi.fn();
    registerEditSwitchPrompt(runtime, prompt);
    registerEditorActions(runtime, "furniture", { save: async () => true, discard });
    store.setState({ phase: "ready", routeCatalogLoad: catalog, routes: [cable], furnishingsEditing: true,
      selection: { kind: "room", id: "r-l-a" } });
    await nav.visit("ready");
    expect(prompt).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledOnce();
    expect(fit).not.toHaveBeenCalled();
    expect(readUrlState(search()).selection).toEqual({ kind: "room", id: "r-l-a" });
  });

  it("leaves a kept draft and its filters intact and rechecks the saved route after discard", async () => {
    const { nav, store, runtime, setSearch, search, fit, notify } = fixture(routeLink);
    store.setState({ phase: "ready", routes: [cable], routeCatalogLoad: catalog, activeRoutesOnly: true,
      selection: { kind: "room", id: "r-l-a" }, renovationDate: "2025-01-01" });
    store.getState().beginRouteDraft(cable);
    store.getState().setRoutePoint(0, [0, 0, 0]);
    const discard = vi.fn(store.getState().cancelRouteDraft);
    registerEditorActions(runtime, "route", { save: async () => true, discard });
    registerEditSwitchPrompt(runtime, async () => "keep" as const);
    await nav.visit("ready");
    expect(discard).not.toHaveBeenCalled();
    expect(readUrlState(search()).selection).toEqual({ kind: "room", id: "r-l-a" });
    expect(store.getState()).toMatchObject({ routeDraft: { id: cable.id }, activeRoutesOnly: true, renovationDate: "2025-01-01" });
    expect(notify).not.toHaveBeenCalled();
    expect(fit).not.toHaveBeenCalled();
    setSearch(routeLink);
    registerEditSwitchPrompt(runtime, async () => "discard" as const);
    await nav.visit("ready");
    expect(discard).toHaveBeenCalledOnce();
    expect(fit.mock.calls[0]?.[0].equals(routeBox3(cable))).toBe(true);
  });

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
