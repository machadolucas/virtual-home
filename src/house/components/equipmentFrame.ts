import type { HouseRuntime } from "../runtime";
import { clipGroupOf, isRoofGroup } from "../model/explodeGroups";
import { cutRange, equipmentBox } from "../model/framingBoxes";
import type { ManifestIndex } from "../model/manifestIndex";
import type { Placement, PlacementId } from "../model/types";
import type { HouseStore } from "../store/createHouseStore";
import { requestEditSwitch } from "./edit/confirmSwitch";

export function isRoofFixture(index: ManifestIndex, placement: Placement) {
  return Boolean(placement.surfaceId && isRoofGroup(clipGroupOf(index, placement.surfaceId)));
}

/** Cut planes use physical metres, even while the floor or roof is exploded. */
export function revealPointInSection(state: HouseStore, position: Placement["position"]) {
  const { cut, index } = state;
  if (!cut.enabled || !index) return;
  const { vertical } = cut;
  const above = position[1] > cut.y;
  const outside = vertical && (position[vertical.axis === "x" ? 0 : 2] - vertical.v) * vertical.sign > 0;
  if (above || outside) state.setCut({
    ...(above && { y: Math.min(equipmentBox({ position }).max[1], cutRange(index).max) }),
    ...(outside && { vertical: null }),
  });
}

/** Use only after validating the placement against the current map. */
export function selectPlacedEquipment(runtime: HouseRuntime, placement: Placement) {
  const state = runtime.store.getState();
  const selection = { kind: "equipment" as const, id: placement.id };
  if (state.canvasUnavailable || !runtime.camera) {
    runtime.select(selection);
    return;
  }
  const layer = placement.symbol === "tree" ? "trees" : "equipment";
  if (!state.layers[layer]) state.setLayer(layer, true);
  if (state.index && isRoofFixture(state.index, placement)) {
    // SceneRoot opens the shell on automatic focus, which would hide an eave
    // fixture again. Select first and frame only once the roof group is visible.
    runtime.select(selection);
    if (!state.roofVisible) state.setRoofVisible(true);
    revealPointInSection(state, placement.position);
    // A roof reveal clears focus and normally counts as a manual wall override.
    // Keep automatic wall behaviour for the next indoor selection.
    runtime.store.setState({ focusSelection: selection, wallModeExplicit: state.wallModeExplicit });
    void runtime.camera.frameSelection();
    return;
  }
  revealPointInSection(state, placement.position);
  runtime.select(selection, { frame: true });
}

/** Explicit framing may reveal the requested layer. Simple inspection leaves it alone. */
export function framePlacedEquipment(runtime: HouseRuntime, id: PlacementId, options: {
  beforeSelect?: () => void; onInspect?: () => void;
} = {}) {
  const snapshot = runtime.store.getState();
  const original = snapshot.placements.find(row => row.id === id);
  return requestEditSwitch(runtime, () => {
    const state = runtime.store.getState();
    const placement = state.placements.find(row => row.id === id);
    if (!original || !placement || original.modelId !== snapshot.modelId ||
        state.fingerprint !== snapshot.fingerprint || state.modelId !== snapshot.modelId ||
        placement.equipmentId !== original.equipmentId || placement.modelId !== state.modelId ||
        !placement.isCurrentPlacement || !placement.position.every(Number.isFinite)) {
      state.announce("This position is unavailable on the current house map.");
      return;
    }
    options.beforeSelect?.();
    selectPlacedEquipment(runtime, placement);
    options.onInspect?.();
  });
}
