import { describe, expect, it, vi } from "vitest";
import type CameraControls from "camera-controls";
import { reopenModelFixView, snapshotModelFixView } from "@/house/modelFixApi";
import { modelFixViewpoint } from "@/house/modelFixTypes";
import { createRuntime, type CameraApi } from "@/house/runtime";
import { frameBrowserRoute } from "@/house/components/routeFrame";
import { registerEditorActions, registerEditSwitchPrompt } from "@/house/components/edit/confirmSwitch";
import { createMemoryDataApi } from "@/house/store/dataApi";
import { canShowRouteInView, isRouteVisible, routeVisibilityBlockers } from "@/house/model/routeVisibility";
import type { Route } from "@/house/model/types";
import { createHouseStore } from "@/house/store/createHouseStore";

const duct: Route = {
  id: "fixture-duct",
  modelId: "fixture-house",
  name: "Synthetic supply duct",
  kind: "duct",
  system: "ventilation",
  points: [[1, 0.4, 1], [2, 0.4, 1]],
  segments: [{ floorId: "f-lower", roomId: "r-l-a" }],
  certainty: "measured",
  lifecycle: "installed",
  flowState: "active",
  installedAt: "2024-06-01",
  endpoints: [],
  photoIds: [],
};

const formerPipe: Route = {
  ...duct,
  id: "fixture-old-pipe",
  name: "Synthetic former pipe",
  kind: "pipe",
  system: "water",
  lifecycle: "removed",
  flowState: "unknown",
  installedAt: "2001-01-01",
  removedAt: "2023-01-01",
};

function filteredStore() {
  const store = createHouseStore();
  const state = store.getState();
  state.setRoutes([duct, formerPipe]);
  state.setSelection({ kind: "route", id: duct.id });
  state.toggleRouteKind("duct");
  state.toggleRouteKind("pipe");
  state.setLayer("routes", false);
  state.toggleSystem("ventilation");
  state.toggleSystem("water");
  state.setActiveRoutesOnly(true);
  return store;
}

describe("all infrastructure visibility", () => {
  it("hides every kind together and can restore either one kind or all kinds", () => {
    const store = createHouseStore();
    const state = store.getState();
    const kinds = Object.keys(state.visibleRouteKinds) as Array<Route["kind"]>;
    const routes = kinds.map((kind) => ({ ...duct, id: `test-${kind}`, kind }));
    state.setRoutes(routes);
    state.setLayer("equipment", false);
    state.toggleRouteKind("cable");
    expect(routes.filter((route) => isRouteVisible(route, store.getState()))).toHaveLength(kinds.length - 1);

    state.setInfrastructureVisible(true);
    expect(routes.every((route) => isRouteVisible(route, store.getState()))).toBe(true);
    state.setInfrastructureVisible(false);
    expect(routes.some((route) => isRouteVisible(route, store.getState()))).toBe(false);
    expect(Object.values(store.getState().visibleRouteKinds).some(Boolean)).toBe(false);

    state.toggleRouteKind("valve");
    expect(routes.filter((route) => isRouteVisible(route, store.getState())).map((route) => route.kind)).toEqual(["valve"]);
    state.setInfrastructureVisible(true);
    expect(routes.every((route) => isRouteVisible(route, store.getState()))).toBe(true);
    expect(store.getState().layers.equipment).toBe(false);
  });

  it("keeps independent route filters and the editor draft when toggled", () => {
    const store = filteredStore();
    store.setState({ routeDraft: formerPipe, renovationDate: "2022-01-01" });
    const before = store.getState();

    before.setInfrastructureVisible(false);
    before.setInfrastructureVisible(true);
    const after = store.getState();

    expect(after.visibleSystems).toBe(before.visibleSystems);
    expect(after.activeRoutesOnly).toBe(true);
    expect(after.renovationDate).toBe("2022-01-01");
    expect(after.routeDraft).toBe(formerPipe);
    expect(after.routes).toBe(before.routes);
    expect(routeVisibilityBlockers(duct, after)).toEqual(["system", "date"]);
  });
});

describe("framing a route from Browse house", () => {
  const cable: Route = { ...duct, kind: "cable", system: "network", flowState: "unknown" };
  const plan: Route = { ...duct, lifecycle: "planned", flowState: "unknown" };

  function browser(route: Route) {
    const store = filteredStore();
    store.setState({
      modelId: duct.modelId, fingerprint: "fixture", activeRoutesOnly: false,
      selection: null, routes: [route],
    });
    const runtime = createRuntime({ store, dataApi: createMemoryDataApi(), base: "/fixture" });
    const frames: boolean[] = [];
    runtime.camera = { frameSelection: async () => {
      frames.push(isRouteVisible(route, store.getState()));
    } } as CameraApi;
    const clear = vi.fn(() => runtime.select(null));
    const inspect = vi.fn();
    return { store, runtime, frames, clear, inspect, frame: () => frameBrowserRoute(runtime, route.id, clear, inspect) };
  }

  it.each([duct, cable, plan])("reveals a $lifecycle $kind before framing it once", async (route) => {
    const { store, runtime, frames, frame, inspect } = browser(route);
    const before = store.getState();
    runtime.select({ kind: "route", id: route.id });
    expect(frames).toEqual([]);
    expect(isRouteVisible(route, store.getState())).toBe(false);
    await frame();
    expect(frames).toEqual([true]);
    expect(inspect).toHaveBeenCalledOnce();
    expect(store.getState()).toMatchObject({
      selection: { kind: "route", id: route.id }, focusSelection: { kind: "route", id: route.id },
      layers: { ...before.layers, routes: true },
      visibleRouteKinds: { ...before.visibleRouteKinds, [route.kind]: true },
      visibleSystems: { ...before.visibleSystems, [route.system]: true },
    });
  });

  it.each([
    { route: plan, activeRoutesOnly: true, renovationDate: null },
    { route: duct, activeRoutesOnly: false, renovationDate: "2020-01-01" },
    { route: formerPipe, activeRoutesOnly: false, renovationDate: "2022-01-01" },
  ])("inspects a hidden $route.lifecycle run without overriding its scope", async ({ route, ...scope }) => {
    const { store, frame, frames, inspect } = browser(route);
    store.setState(scope);
    const before = store.getState();
    await frame();
    expect(frames).toEqual([]);
    expect(inspect).toHaveBeenCalledOnce();
    expect(store.getState()).toMatchObject({
      ...scope, selection: { kind: "route", id: route.id }, focusSelection: null,
      layers: before.layers, visibleRouteKinds: before.visibleRouteKinds, visibleSystems: before.visibleSystems,
    });
  });

  it.each(["missing", "new model", "stale", "invalid path", "keep draft"])("checks the run again after an editor prompt (%s)", async (change) => {
    const { store, runtime, frame, frames, inspect, clear } = browser(duct);
    store.setState({ routeDraft: duct });
    registerEditSwitchPrompt(runtime, async () => change === "keep draft" ? "keep" : "discard");
    registerEditorActions(runtime, "route", {
      save: async () => false,
      discard() {
        store.setState({ routeDraft: null });
        if (change === "missing") store.setState({ routes: [] });
        if (change === "new model") store.setState({ fingerprint: "replaced" });
        if (change === "stale") store.setState({ routes: [{ ...duct, needsReconciliation: true }] });
        if (change === "invalid path") store.setState({ routes: [{ ...duct, points: [[0, 0, 0], [1, NaN, 1]] }] });
      },
    });
    await frame();
    expect(clear).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(frames).toEqual([]);
    expect(store.getState().layers.routes).toBe(false);
    expect(store.getState().selection).toBeNull();
    expect(store.getState().routeDraft).toBe(change === "keep draft" ? duct : null);
  });
});

describe("reopening a model fix", () => {
  it.each(["mr", "vr"] as const)("restores a native %s view independently of desktop filters and framing", async (mode) => {
    const store = filteredStore();
    const runtime = createRuntime({ store, dataApi: createMemoryDataApi(), base: "/fixture" });
    const fingerprint = "1234abcd";
    store.setState({
      fingerprint, modelId: duct.modelId, renovationDate: "2022-01-01",
      cut: { enabled: true, y: 1, vertical: { axis: "x", v: 2, sign: 1 } },
      explode: { enabled: true, gap: 5, locked: false },
      focusSelection: { kind: "route", id: formerPipe.id },
    });
    const zoomTo = vi.fn();
    runtime.controls = {
      camera: { type: "PerspectiveCamera" }, setLookAt: vi.fn(), zoomTo, update: vi.fn(),
    } as unknown as CameraControls;
    const camera = { position: [1, 1.65, 2], target: [1, 1.65, 1], projection: "perspective", quaternion: [0, 0, 0, 1] };
    const context = { floorId: "f-lower", roomId: "r-l-a" };
    const viewpoint = modelFixViewpoint.parse({
      mode, camera, context,
      view: {
        viewMode: "overview", activeFloorId: context.floorId, wallMode: "closed",
        activeRoutesOnly: true, visibleRouteKinds: { duct: true, pipe: false },
        layers: { routes: true, equipment: false }, selection: { kind: "route", id: duct.id },
      },
      ...(mode === "mr" && { overlay: "ducts", routeMeasurement: {
        ...context, routeId: duct.id, position: [1, 0.41, 1], selectedSpan: duct.points, method: "two_aims", registrationErrorM: 0.02,
      } }),
    });
    const desktop = snapshotModelFixView(runtime, "desktop", { ...viewpoint.camera, zoom: 2 });
    const meta = { id: "fixture", capturedAtMs: 1, imageCount: 1 };
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => callback(0));
    try {
      await reopenModelFixView(runtime, { ...meta, content: mode === "mr" ? "ar_overlay_only" : "vr_scene", fingerprint, viewpoint });
      expect(store.getState()).toMatchObject({
        viewMode: "overview", activeFloorId: context.floorId, selection: { kind: "route", id: duct.id },
        cut: { enabled: false, vertical: null }, explode: { enabled: false }, renovationDate: null,
        focusSelection: null, layers: { equipment: false, routes: true }, visibleRouteKinds: { pipe: false },
      });
      expect(isRouteVisible(duct, store.getState())).toBe(true);
      expect(isRouteVisible(formerPipe, store.getState())).toBe(false);
      expect(zoomTo).toHaveBeenLastCalledWith(1, false);

      await reopenModelFixView(runtime, { ...meta, content: "house_view", ...desktop });
      expect(store.getState()).toMatchObject(desktop.viewpoint.view!);
      expect(isRouteVisible(duct, store.getState())).toBe(false);
      expect(zoomTo).toHaveBeenLastCalledWith(2, false);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("show the selected route in view", () => {
  it("only enables its disabled switches together and leaves other route switches and drafts alone", () => {
    const store = filteredStore();
    // An unrelated active editor or a historic comparison must not be changed by this view action.
    store.setState({ routeDraft: formerPipe, renovationDate: "2025-01-01" });
    const before = store.getState();
    const blockers = routeVisibilityBlockers(duct, before);
    expect(blockers).toEqual(["layer", "kind", "system"]);
    expect(canShowRouteInView(duct, blockers)).toBe(true);
    expect(isRouteVisible(duct, before)).toBe(false);
    const updates: boolean[] = [];
    const unsubscribe = store.subscribe((state) => updates.push(isRouteVisible(duct, state)));

    before.showRouteInView(duct.id);
    unsubscribe();
    const after = store.getState();
    expect(updates).toEqual([true]);
    expect(after.visibleSystems).toEqual({ ...before.visibleSystems, ventilation: true });
    expect(after.visibleRouteKinds).toEqual({ ...before.visibleRouteKinds, duct: true });
    expect(after.layers).toEqual({ ...before.layers, routes: true });
    expect(after.renovationDate).toBe(before.renovationDate);
    expect(after.activeRoutesOnly).toBe(true);
    expect(after.routeDraft).toBe(formerPipe);
    expect(after.routes).toBe(before.routes);
    expect(isRouteVisible(formerPipe, after)).toBe(false);
  });

  it("does not bypass renovation dates or dated and active-only rules for former routes", () => {
    const store = filteredStore();
    store.getState().setRenovationDate("2022-01-01");
    let before = store.getState();
    expect(routeVisibilityBlockers(duct, before)).toContain("date");
    before.showRouteInView(duct.id);
    expect(store.getState()).toBe(before);

    before.setSelection({ kind: "route", id: formerPipe.id });
    before = store.getState();
    expect(routeVisibilityBlockers(formerPipe, before)).toContain("active-only");
    expect(routeVisibilityBlockers(formerPipe, before)).not.toContain("date");
    before.showRouteInView(formerPipe.id);
    expect(store.getState()).toBe(before);
    expect(routeVisibilityBlockers(formerPipe, createHouseStore().getState())).toEqual(["date"]);
    expect(isRouteVisible(formerPipe, { ...createHouseStore().getState(), renovationDate: "2022-01-01" })).toBe(true);
  });

  it("does not expose the selected draft or act on a stale selection", () => {
    const store = filteredStore();
    store.setState({ routeDraft: duct });
    let before = store.getState();
    expect(routeVisibilityBlockers(duct, before)).toContain("draft");
    before.showRouteInView(duct.id);
    expect(store.getState()).toBe(before);

    store.setState({ routeDraft: null, selection: { kind: "route", id: formerPipe.id } });
    before = store.getState();
    before.showRouteInView(duct.id);
    expect(store.getState()).toBe(before);
  });
});
