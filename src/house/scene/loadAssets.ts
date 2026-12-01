/**
 * Tiered, abortable, per-asset-isolated GLB loading.
 *
 * Deliberately **not** `useLoader` / `useGLTF`: both cache globally by URL, so after the workspace
 * unmounts drei's cache would still hold ~400 geometries alive until `useGLTF.clear()` is called
 * by hand, and Suspense-based loading makes per-asset error isolation and abort awkward.
 * An owned fetch followed by GLTF parsing gives abort, per-asset failure, deterministic disposal and
 * tier ordering.
 *
 * No DRACO / meshopt / KTX2 decoder is installed: the GLBs are plain, uncompressed, indexed
 * POSITION + NORMAL, so a decoder would add a WASM download and a worker for no benefit.
 */
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { LoaderUtils, type Group } from "three";
import type { ManifestIndex } from "@/house/model/manifestIndex";
import type { Asset, AssetId } from "@/house/model/types";
import { disposeAssetRoots } from "./dispose";

export type TierName = "shell" | "site" | "structure" | "scan";

export interface Tier {
  name: TierName;
  assets: Asset[];
  /** Tier 0 blocks `interactive`; later tiers arrive during `enriching`. */
  blocksInteractive: boolean;
}

/** Structural element kinds; a `detail` asset made only of these belongs to the structure tier. */
const STRUCTURAL_KINDS = new Set([
  "truss",
  "beam",
  "footing",
  "slab",
  "slab-edge",
  "frame",
  "concrete",
]);

function isStructureAsset(index: ManifestIndex, asset: Asset): boolean {
  if (asset.kind !== "detail") return false;
  const kinds = new Set<string>();
  for (const e of index.manifest.elements)
    if (e.nodeRefs[0]?.assetId === asset.id) kinds.add(e.kind);
  return kinds.size > 0 && [...kinds].every((k) => STRUCTURAL_KINDS.has(k));
}

/**
 * Priority tiers.
 *
 * `loadByDefault` is honoured as the package's statement of *which* assets are part of the default
 * set; the split into tiers is a client-side **scheduling** decision so the shell can go
 * interactive before the heavy structure geometry arrives. Documented in `docs/model-contract.md`.
 */
export function planTiers(index: ManifestIndex): Tier[] {
  const shell: Asset[] = [];
  const site: Asset[] = [];

  for (const asset of index.manifest.assets) {
    if (asset.kind === "scan-reference" || isStructureAsset(index, asset)) continue;
    if (asset.kind === "terrain") {
      site.push(asset);
      continue;
    }
    shell.push(asset);
  }

  return [
    { name: "shell", assets: shell.filter((a) => a.loadByDefault), blocksInteractive: true },
    { name: "site", assets: site.filter((a) => a.loadByDefault), blocksInteractive: false },
  ];
}

export function scanTier(index: ManifestIndex): Tier {
  return {
    name: "scan",
    assets: index.manifest.assets.filter((a) => a.kind === "scan-reference"),
    blocksInteractive: false,
  };
}

export function structureTier(index: ManifestIndex): Tier {
  return {
    name: "structure",
    assets: index.manifest.assets.filter((a) => isStructureAsset(index, a)),
    blocksInteractive: false,
  };
}

export interface LoadCallbacks {
  onAsset: (assetId: AssetId, root: Group, scenes: readonly Group[]) => void;
  onFail: (assetId: AssetId, error: unknown) => void;
  onProgress?: (assetId: AssetId, loaded: number, total: number) => void;
}

export interface LoadContext {
  /** `/api/house-model/<modelId>` */
  base: string;
  fingerprint: string;
  signal: AbortSignal;
  /** Monotonic token: an `onAsset` for a stale token disposes instead of inserting. */
  token: number;
  currentToken: () => number;
}

export const assetUrl = (base: string, assetId: AssetId, fingerprint: string): string =>
  `${base}/assets/${encodeURIComponent(assetId)}?v=${encodeURIComponent(fingerprint)}`;

export const manifestUrl = (base: string, fingerprint: string): string =>
  `${base}/manifest?v=${encodeURIComponent(fingerprint)}`;

export const statusUrl = (base: string): string => `${base}/status`;

/**
 * Load one tier. `Promise.allSettled`, never `Promise.all`: one failed asset must degrade the
 * workspace, not fail it.
 */
export async function loadTier(
  tier: Tier,
  ctx: LoadContext,
  cb: LoadCallbacks,
): Promise<{ loaded: AssetId[]; failed: AssetId[] }> {
  const isCurrent = () => !ctx.signal.aborted && ctx.currentToken() === ctx.token;
  const loaded: AssetId[] = [];
  const failed: AssetId[] = [];
  if (!isCurrent()) return { loaded, failed };

  const loader = new GLTFLoader();
  const results = await Promise.allSettled(
    tier.assets.map(async (asset) => {
      const url = assetUrl(ctx.base, asset.id, ctx.fingerprint);
      // Three's FileLoader shares in-flight requests by URL across every LoadingManager.
      // Owning this transfer keeps an aborted generation from cancelling its replacement.
      const response = await fetch(url, { credentials: "same-origin", signal: ctx.signal });
      if (!isCurrent()) {
        void response.body?.cancel().catch(() => {});
        return false;
      }
      if (!response.ok) throw new Error(`asset ${asset.id}: HTTP ${response.status}`);

      const total = Number(response.headers.get("x-file-size") ?? response.headers.get("content-length"));
      const onProgress = cb.onProgress;
      let body = response;
      if (onProgress && total > 0 && response.body) {
        let bytesRead = 0;
        body = new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, stream) {
            bytesRead += chunk.byteLength;
            if (isCurrent()) onProgress(asset.id, bytesRead, total);
            stream.enqueue(chunk);
          },
        })));
      }
      const bytes = await body.arrayBuffer();
      if (!isCurrent()) return false;
      const gltf = await loader.parseAsync(bytes, LoaderUtils.extractUrlBase(url));
      if (!isCurrent()) {
        // Embedded image decoding can complete after the transfer's signal has been aborted.
        disposeAssetRoots([gltf.scene, ...gltf.scenes]);
        return false;
      }
      cb.onAsset(asset.id, gltf.scene, gltf.scenes);
      return true;
    }),
  );

  if (!isCurrent()) return { loaded, failed };
  results.forEach((result, i) => {
    if (!isCurrent()) return;
    const asset = tier.assets[i];
    if (!asset) return;
    if (result.status === "rejected") {
      failed.push(asset.id);
      cb.onFail(asset.id, result.reason);
    } else if (result.value) {
      loaded.push(asset.id);
    }
  });

  return isCurrent() ? { loaded, failed } : { loaded: [], failed: [] };
}

export interface StatusResponse {
  installed: boolean;
  modelId: string | null;
  fingerprint: string | null;
  generated: string | null;
  schemaVersion: string | null;
  name: string | null;
  assets: Array<{
    id: string;
    path: string;
    kind: string;
    loadByDefault: boolean;
    present: boolean;
    bytes: number | null;
    sha256?: string;
  }>;
  diagnostics: Array<{ severity: string; code: string; message: string; ids?: string[] }>;
  issues: Array<{ id: string; severity: string; description: string; affects: string[] }>;
}

/** The discovery hop. `no-store`: this is what hands us the current fingerprint. */
export async function fetchStatus(base: string, signal?: AbortSignal): Promise<StatusResponse> {
  const res = await fetch(statusUrl(base), { cache: "no-store", credentials: "same-origin", signal });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()) as StatusResponse;
}

export async function fetchManifestJson(
  base: string,
  fingerprint: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const res = await fetch(manifestUrl(base, fingerprint), { credentials: "same-origin", signal });
  if (res.status === 409) throw new Error("stale_fingerprint");
  if (!res.ok) throw new Error(`manifest ${res.status}`);
  return (await res.json()) as unknown;
}
