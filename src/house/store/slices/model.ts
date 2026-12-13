import type { StateCreator } from "zustand";
import type { Diagnostic } from "@/house/model/crossref";
import type { ManifestIndex } from "@/house/model/manifestIndex";
import type { AssetId, LoadPhase } from "@/house/model/types";
import type { HouseStore, Mutators } from "../createHouseStore";
import { initialSurfaceAppearance } from "./color";

export interface PackageIssue {
  id: string;
  severity: string;
  description: string;
  affects: string[];
}

export interface ModelSlice {
  phase: LoadPhase;
  canvasUnavailable: boolean;
  modelId: string | null;
  fingerprint: string | null;
  /** Kept out of React state elsewhere; here only so panels can read names and footprints. */
  index: ManifestIndex | null;
  diagnostics: Diagnostic[];
  issues: PackageIssue[];
  /** Asset ids the server says are present but that failed to load. */
  failedAssetIds: AssetId[];
  loadedAssetIds: AssetId[];
  tier0AssetIds: AssetId[];
  missingAssetIds: AssetId[];
  fatal: { code: string; message: string; details?: string[] } | null;

  setPhase(phase: LoadPhase): void;
  setPackage(p: {
    modelId: string;
    fingerprint: string;
    index: ManifestIndex;
    diagnostics: Diagnostic[];
    issues: PackageIssue[];
    missingAssetIds: AssetId[];
    tier0AssetIds: AssetId[];
  }): void;
  beginAssetLoad(): void;
  publishAssetResults(loaded: readonly AssetId[], failed: readonly AssetId[]): void;
  setFatal(code: string, message: string, details?: string[]): void;
  resetModel(): void;
}

export const initialModel = {
  phase: "idle" as LoadPhase,
  canvasUnavailable: false,
  modelId: null,
  fingerprint: null,
  index: null,
  diagnostics: [] as Diagnostic[],
  issues: [] as PackageIssue[],
  failedAssetIds: [] as AssetId[],
  loadedAssetIds: [] as AssetId[],
  tier0AssetIds: [] as AssetId[],
  missingAssetIds: [] as AssetId[],
  fatal: null,
};

export const createModelSlice: StateCreator<HouseStore, Mutators, [], ModelSlice> = (set) => ({
  ...initialModel,

  setPhase: (phase) => set({ phase }),

  setPackage: (p) =>
    set((state) => ({
      modelId: p.modelId,
      fingerprint: p.fingerprint,
      index: p.index,
      diagnostics: p.diagnostics,
      issues: p.issues,
      missingAssetIds: p.missingAssetIds,
      tier0AssetIds: p.tier0AssetIds,
      fatal: null,
      ...(state.modelId !== p.modelId || state.fingerprint !== p.fingerprint
        ? { ...initialSurfaceAppearance, loadedAssetIds: [], failedAssetIds: [], routes: [], endpoints: [], routeCatalogLoad: null, endpointCatalogLoad: null }
        : {}),
    })),

  beginAssetLoad: () =>
    set((s) => ({
      phase: "loading",
      ...(s.loadedAssetIds.length ? { loadedAssetIds: [] } : {}),
      ...(s.failedAssetIds.length ? { failedAssetIds: [] } : {}),
    })),

  publishAssetResults: (loaded, failed) => {
    if (!loaded.length && !failed.length) return;
    set((s) => {
      const loadedAssetIds = [...new Set([...s.loadedAssetIds, ...loaded])];
      const successful = new Set(loaded);
      const failedAssetIds = [...new Set([...s.failedAssetIds, ...failed])].filter((id) => !successful.has(id));
      const loadedChanged = loadedAssetIds.length !== s.loadedAssetIds.length;
      const failedChanged = failedAssetIds.length !== s.failedAssetIds.length
        || failedAssetIds.some((id, i) => id !== s.failedAssetIds[i]);
      if (!loadedChanged && !failedChanged) return s;
      return {
        loadedAssetIds: loadedChanged ? loadedAssetIds : s.loadedAssetIds,
        failedAssetIds: failedChanged ? failedAssetIds : s.failedAssetIds,
      };
    });
  },

  setFatal: (code, message, details) => set({ phase: "failed", fatal: { code, message, details } }),

  resetModel: () => set({ ...initialModel, ...initialSurfaceAppearance, routes: [], endpoints: [], routeCatalogLoad: null, endpointCatalogLoad: null }),
});
