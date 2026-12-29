import { requestEditSwitch } from "@/house/components/edit/confirmSwitch";
import { selectPlacedEquipment } from "@/house/components/equipmentFrame";
import { routeVisibilityBlockers } from "@/house/model/routeVisibility";
import type { HouseRuntime } from "@/house/runtime";
import type { Selection } from "@/house/model/types";
import type { HouseStore } from "./createHouseStore";
import { loadHouseRoutes } from "./infraCatalog";
import { readUrlState, writeUrlState } from "./urlSync";

type PlacementLoad = "loading" | "ready" | "failed";
type Address = {
  read(): string | null;
  replace(search: string): void;
  notify(message: string, options?: { tone?: "info"; retry?: () => void }): void;
};

function mapReady(state: HouseStore) {
  return state.index !== null && (state.canvasUnavailable || ["interactive", "enriching", "ready", "degraded"].includes(state.phase));
}

function selectionExists(state: HouseStore, selection: Selection): boolean {
  if (!state.index) return false;
  switch (selection.kind) {
    case "room": return state.index.rooms.has(selection.id);
    case "surface": return state.index.surfaces.has(selection.id);
    case "element": return state.index.elements.has(selection.id);
    case "floor": return state.index.floors.has(selection.id);
    case "building": return state.index.buildings.has(selection.id);
    default: return true;
  }
}

function routeForLink(state: HouseStore, id: string) {
  const route = state.routes.find(r => r.id === id && r.modelId === state.modelId);
  if (!route || route.needsReconciliation || route.removedAt != null ||
      (route.lifecycle !== "installed" && route.lifecycle !== "planned") ||
      route.points.length < 2 || !route.points.every(p => p.length === 3 && p.every(Number.isFinite))) return null;
  return route;
}

/** A record link can target a plan or an inactive run. Only relax filters that hide this run. */
function revealLinkedRoute(runtime: HouseRuntime, id: string, address: Address): boolean {
  const state = runtime.store.getState();
  const route = routeForLink(state, id);
  if (!route) return false;
  const blockers = routeVisibilityBlockers(route, state);
  if (blockers.includes("draft")) return false;
  if (!blockers.length) return true;
  const activeOnly = blockers.includes("active-only");
  const date = blockers.includes("date");
  runtime.store.setState({
    ...(blockers.includes("layer") && { layers: { ...state.layers, routes: true } }),
    ...(blockers.includes("kind") && { visibleRouteKinds: { ...state.visibleRouteKinds, [route.kind]: true } }),
    ...(blockers.includes("system") && { visibleSystems: { ...state.visibleSystems, [route.system]: true } }),
    ...(activeOnly && { activeRoutesOnly: false }),
    ...(date && { renovationDate: null }),
  });
  if (activeOnly || date) {
    const filters = [activeOnly && "“Active pipes and ducts only”", date && "the renovation date filter"].filter(Boolean);
    address.notify(`Turned off ${filters.join(" and ")} to show this route.`, { tone: "info" });
  }
  return true;
}

/** A local pick updates the address without reframing. A new incoming address frames exactly once. */
export function houseUrlNavigation(runtime: HouseRuntime, address: Address) {
  let applied: string | null = null;
  let waiting: string | null = null;
  let applying = false;
  let queued: PlacementLoad | null = null;
  let appliedWithoutCanvas = false;
  let fingerprint: string | null = null;
  let failedCatalog: HouseStore["routeCatalogLoad"] = null;

  function write(search: string, state: HouseStore) {
    appliedWithoutCanvas = false;
    applied = writeUrlState(search, {
      selection: state.selection, activeFloorId: state.activeFloorId, viewMode: state.viewMode, projection: state.projection,
    });
    if (applied !== search) address.replace(applied);
  }
  const navigation = {
    async visit(placementLoad: PlacementLoad): Promise<void> {
      // Revisit the latest address if data or navigation changes during the edit prompt.
      if (applying) { queued = placementLoad; return; }
      const search = address.read();
      if (search === null) { waiting = null; return; }
      const state = runtime.store.getState();
      if (fingerprint !== state.fingerprint) { fingerprint = state.fingerprint; applied = null; }
      const restoredCanvas = appliedWithoutCanvas && !state.canvasUnavailable && mapReady(state);
      if (search === applied && !restoredCanvas) return;
      if (waiting !== search) failedCatalog = null;
      waiting = search;
      if (!mapReady(state) || !state.index) return;
      const url = readUrlState(search);
      const selection = url.selection;
      const load = state.routeCatalogLoad;
      if (selection?.kind === "equipment" && placementLoad === "loading") return;
      if (selection?.kind === "route") {
        if (!load || load.modelId !== state.modelId || load.fingerprint !== state.fingerprint || load.status === "loading") return;
        if (load.status === "error") {
          // Keep the address pending so a retry can finish it unless a newer pick wins.
          if (failedCatalog !== load) {
            failedCatalog = load;
            address.notify("Infrastructure routes could not be loaded.", { retry: () => {
              if (address.read() === search && runtime.store.getState().routeCatalogLoad === load) {
                void loadHouseRoutes(runtime, true);
              }
            } });
          }
          return;
        }
      }

      const wholeHouse = search === "" && applied !== null;
      const editing = state.editing || state.furnishingsEditing || state.routeDraft || state.editorSaving;
      if (selection?.kind === "route" && editing && !routeForLink(state, selection.id)) {
        // Never ask to save or discard an open draft for an unavailable destination.
        waiting = null;
        write(search, state);
        address.notify("This route is unavailable on the current house map.");
        return;
      }
      applying = true;
      appliedWithoutCanvas = false;
      applied = search;
      waiting = null;
      try {
        const focus = () => {
          if (address.read() !== search) return;
          const state = runtime.store.getState();
          if (selection?.kind === "route" && (state.routeCatalogLoad !== load || !mapReady(state))) {
            applied = null;
            queued ??= placementLoad;
            return;
          }
          if (selection?.kind === "route" && !revealLinkedRoute(runtime, selection.id, address)) {
            runtime.select(null);
            address.notify("This route is unavailable on the current house map.");
            return;
          }
          const placement = selection?.kind === "equipment"
            ? state.placements.find(p => p.id === selection.id && p.modelId === state.modelId && p.isCurrentPlacement)
            : undefined;
          if (selection?.kind === "equipment") {
            if (!placement || placementLoad === "failed") {
              runtime.select(null);
              address.notify(placementLoad === "failed" ? "Equipment placements could not be loaded." : "This placement is unavailable on the current house map.");
              return;
            }
            if (state.canvasUnavailable || !runtime.camera) {
              appliedWithoutCanvas = true;
              runtime.select(selection);
              return;
            }
          }
          if (url.activeFloorId && state.index?.floors.has(url.activeFloorId)) state.isolateFloor(url.activeFloorId);
          if (url.viewMode) state.setViewMode(url.viewMode);
          if (url.projection) state.setProjection(url.projection);
          if (wholeHouse) {
            runtime.select(null);
            state.applyOverview();
            void runtime.camera?.overview();
            return;
          }
          if (!selection) return;
          if (!selectionExists(state, selection)) {
            runtime.select(null);
            address.notify("This location is unavailable on the current house map.");
            return;
          }
          if (["room", "equipment", "building", "floor", "element", "route"].includes(selection.kind)) {
            // Plain record links should reveal the target even when an old floor or cut hides it.
            if (!url.activeFloorId && !url.viewMode && !url.projection) state.applyOverview();
            if (selection.kind !== "building") state.setWallMode("contextual", false);
          }
          appliedWithoutCanvas = state.canvasUnavailable;
          if (placement) selectPlacedEquipment(runtime, placement);
          else runtime.select(selection, state.canvasUnavailable ? { focus: true } : { frame: true });
        };
        if ((selection || wholeHouse) && editing) {
          if (!await requestEditSwitch(runtime, focus) && address.read() === search) write(search, runtime.store.getState());
        } else {
          focus();
        }
      } finally {
        applying = false;
        if (queued) {
          const latest = queued;
          queued = null;
          await navigation.visit(latest);
        }
      }
    },
    changed(next: HouseStore, previous: HouseStore) {
      if (applying || !mapReady(next) || fingerprint !== next.fingerprint) return;
      const changedSelection = next.selection?.kind !== previous.selection?.kind || next.selection?.id !== previous.selection?.id;
      if (!changedSelection && next.activeFloorId === previous.activeFloorId &&
          next.viewMode === previous.viewMode && next.projection === previous.projection) return;
      const search = address.read();
      if (search === null) return;
      // Shell hydration resets its view. Keep the requested selector until its data arrives.
      // An explicit later pick supersedes it and must never be overridden by a late network reply.
      if (applied !== search && !(waiting === search && changedSelection && next.selection)) return;
      waiting = null;
      write(search, next);
    },
  };
  return navigation;
}
