import { requestEditSwitch } from "@/house/components/edit/confirmSwitch";
import type { HouseRuntime } from "@/house/runtime";
import type { Selection } from "@/house/model/types";
import type { HouseStore } from "./createHouseStore";
import { readUrlState, writeUrlState } from "./urlSync";

type PlacementLoad = "loading" | "ready" | "failed";
type Address = { read(): string | null; replace(search: string): void; notify(message: string): void };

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

/** A local pick updates the address without reframing. A new incoming address frames exactly once. */
export function houseUrlNavigation(runtime: HouseRuntime, address: Address) {
  let applied: string | null = null;
  let waiting: string | null = null;
  let applying = false;
  let appliedWithoutCanvas = false;
  let fingerprint: string | null = null;

  function write(search: string, state: HouseStore) {
    applied = writeUrlState(search, {
      selection: state.selection, activeFloorId: state.activeFloorId, viewMode: state.viewMode, projection: state.projection,
    });
    if (applied !== search) address.replace(applied);
  }
  return {
    async visit(placementLoad: PlacementLoad) {
      const search = address.read();
      if (search === null) { waiting = null; return; }
      const state = runtime.store.getState();
      if (fingerprint !== state.fingerprint) { fingerprint = state.fingerprint; applied = null; }
      const restoredCanvas = appliedWithoutCanvas && !state.canvasUnavailable && mapReady(state);
      if ((search === applied && !restoredCanvas) || applying) return;
      waiting = search;
      if (!mapReady(state) || !state.index) return;
      const url = readUrlState(search);
      const selection = url.selection;
      if (selection?.kind === "equipment" && placementLoad === "loading") return;

      const wholeHouse = search === "" && applied !== null;
      applying = true;
      appliedWithoutCanvas = state.canvasUnavailable;
      applied = search;
      waiting = null;
      try {
        const focus = () => {
          if (address.read() !== search) return;
          const state = runtime.store.getState();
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
          if (selection.kind === "equipment") {
            const placement = state.placements.find(p => p.id === selection.id && p.modelId === state.modelId && p.isCurrentPlacement);
            if (!placement || placementLoad === "failed") {
              runtime.select(null);
              address.notify(placementLoad === "failed" ? "Equipment placements could not be loaded." : "This placement is unavailable on the current house map.");
              return;
            }
            const layer = placement.symbol === "tree" ? "trees" : "equipment";
            if (!state.layers[layer]) state.setLayer(layer, true);
          }
          if (!selectionExists(state, selection)) {
            runtime.select(null);
            address.notify("This location is unavailable on the current house map.");
            return;
          }
          if (["room", "equipment", "building", "floor", "element"].includes(selection.kind)) {
            // Plain record links should reveal the target even when an old floor or cut hides it.
            if (!url.activeFloorId && !url.viewMode && !url.projection) state.applyOverview();
            if (selection.kind !== "building") state.setWallMode("contextual", false);
          }
          runtime.select(selection, { frame: true });
        };
        if ((selection || wholeHouse) && (state.editing || state.furnishingsEditing || state.routeDraft || state.editorSaving)) {
          if (!await requestEditSwitch(runtime, focus) && address.read() === search) write(search, runtime.store.getState());
        } else {
          focus();
        }
      } finally { applying = false; }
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
}
