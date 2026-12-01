import { describe, expect, it } from "vitest";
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
  state.setLayer("routes", false);
  state.toggleRouteKind("duct");
  state.toggleRouteKind("pipe");
  state.toggleSystem("ventilation");
  state.toggleSystem("water");
  state.setActiveRoutesOnly(true);
  return store;
}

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
