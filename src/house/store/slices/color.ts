import type { StateCreator } from "zustand";
import { normalizeHex } from "@/house/model/colorPlan";
import { sameFinish, type SurfaceFinish } from "@/house/model/surfaceFinish";
import type { SurfaceId } from "@/house/model/types";
import { applyAppearanceWrites, type ColorOverrideWrite, type SurfaceAppearance } from "../dataApi";
import type { HouseStore, Mutators } from "../createHouseStore";

export type SaveState = "clean" | "saving" | "error" | "local";

export interface ColorSlice extends SurfaceAppearance {
  dirty: ColorOverrideWrite[];
  saveState: SaveState;
  saveError: string | null;

  setOverride(surfaceId: SurfaceId, hex: string): void;
  clearOverride(surfaceId: SurfaceId): void;
  clearOverrides(surfaceIds: readonly SurfaceId[]): void;
  setFinish(surfaceId: SurfaceId, finish: SurfaceFinish): void;
  clearFinish(surfaceId: SurfaceId): void;
  hydrateAppearance(appearance: SurfaceAppearance, acknowledged?: readonly ColorOverrideWrite[]): void;
  setSaveState(state: SaveState, error?: string | null): void;
}

export const initialSurfaceAppearance = {
  overrides: {} as SurfaceAppearance["overrides"],
  finishes: {} as SurfaceAppearance["finishes"],
  dirty: [] as ColorOverrideWrite[],
  saveState: "clean" as SaveState,
  saveError: null,
};

function applyEdits(state: ColorSlice, edits: readonly ColorOverrideWrite[]): Partial<ColorSlice> {
  if (edits.length === 0) return {};
  const dirty = new Map(state.dirty.map((write) => [write.surfaceId, write]));
  for (const edit of edits)
    dirty.set(edit.surfaceId, { ...dirty.get(edit.surfaceId), ...edit });
  return { ...applyAppearanceWrites(state, edits), dirty: [...dirty.values()] };
}

export const createColorSlice: StateCreator<HouseStore, Mutators, [], ColorSlice> = (set) => ({
  ...initialSurfaceAppearance,

  setOverride: (surfaceId, hex) =>
    set((state) => {
      let normalized: string;
      try {
        normalized = normalizeHex(hex);
      } catch {
        return {};
      }
      return state.overrides[surfaceId] === normalized
        ? {}
        : applyEdits(state, [{ surfaceId, colorHex: normalized }]);
    }),

  clearOverride: (surfaceId) =>
    set((state) => Object.hasOwn(state.overrides, surfaceId)
      ? applyEdits(state, [{ surfaceId, colorHex: null }])
      : {}),

  clearOverrides: (surfaceIds) =>
    set((state) => applyEdits(state, surfaceIds
      .filter((surfaceId) => Object.hasOwn(state.overrides, surfaceId))
      .map((surfaceId) => ({ surfaceId, colorHex: null })))),

  setFinish: (surfaceId, finish) =>
    set((state) => sameFinish(state.finishes[surfaceId], finish)
      ? {}
      : applyEdits(state, [{ surfaceId, finish }])),

  clearFinish: (surfaceId) =>
    set((state) => Object.hasOwn(state.finishes, surfaceId)
      ? applyEdits(state, [{ surfaceId, finish: null }])
      : {}),

  hydrateAppearance: (appearance, acknowledged = []) => set((state) => {
    // A reply acknowledges each submitted field independently. A later edit to either field
    // remains optimistic and will be included in the next request.
    const sent = new Map(acknowledged.map((write) => [write.surfaceId, write]));
    const dirty = state.dirty.flatMap((pending) => {
      const match = sent.get(pending.surfaceId);
      if (!match) return [pending];
      const next: ColorOverrideWrite = { surfaceId: pending.surfaceId };
      if (pending.colorHex !== match.colorHex) next.colorHex = pending.colorHex;
      if (!sameFinish(pending.finish, match.finish)) next.finish = pending.finish;
      return next.colorHex !== undefined || next.finish !== undefined ? [next] : [];
    });
    return { ...applyAppearanceWrites(appearance, dirty), dirty };
  }),

  setSaveState: (saveState, saveError = null) => set({ saveState, saveError }),
});
