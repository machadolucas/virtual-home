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
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { LoaderUtils, type Group } from "three";
import type { Asset, AssetId } from "@/house/model/types";
import { assetUrl, type Tier } from "../model/assetTiers";
import { disposeAssetRoots } from "./dispose";

export { assetUrl, planTiers, scanTier, structureTier, type Tier, type TierName } from "../model/assetTiers";

export interface LoadCallbacks {
  onAsset: (assetId: AssetId, root: Group, scenes: readonly Group[]) => void;
  onFail: (assetId: AssetId, error: unknown) => void;
  onProgress?: (assetId: AssetId, loaded: number, total: number) => void;
  onBatch?: (result: TierLoadResult) => void;
}

interface TierLoadResult {
  loaded: AssetId[];
  failed: AssetId[];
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

/**
 * Coalesce near-simultaneous arrivals. A slow or stalled shell transfer must not
 * block progressive display of the rest. The last arrival flushes immediately.
 */
export async function loadTier(
  tier: Tier,
  ctx: LoadContext,
  cb: LoadCallbacks,
): Promise<TierLoadResult> {
  const isCurrent = () => !ctx.signal.aborted && ctx.currentToken() === ctx.token;
  const loaded: AssetId[] = [];
  const failed: AssetId[] = [];
  if (!isCurrent()) return { loaded, failed };

  const loader = new GLTFLoader();
  const fetchAsset = async (asset: Asset) => {
    const url = assetUrl(ctx.base, asset.id, ctx.fingerprint);
    // Three's FileLoader shares in-flight requests by URL across every LoadingManager.
    // Owning this transfer keeps an aborted generation from cancelling its replacement.
    const response = await fetch(url, { credentials: "same-origin", signal: ctx.signal });
    if (!isCurrent()) {
      void response.body?.cancel().catch(() => {});
      return null;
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
    if (!isCurrent()) return null;
    return loader.parseAsync(bytes, LoaderUtils.extractUrlBase(url));
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const staged: Array<{ id: AssetId; gltf: GLTF }> = [];
  const failures: AssetId[] = [];
  const flush = () => {
    timer = undefined;
    const batch: TierLoadResult = { loaded: [], failed: failures.splice(0) };
    for (const { id, gltf } of staged.splice(0)) {
      if (!isCurrent()) {
        disposeAssetRoots([gltf.scene, ...gltf.scenes]);
        continue;
      }
      try {
        cb.onAsset(id, gltf.scene, gltf.scenes);
        batch.loaded.push(id);
      } catch (error) {
        batch.failed.push(id);
        cb.onFail(id, error);
      }
    }
    if (!isCurrent() || (!batch.loaded.length && !batch.failed.length)) return;
    loaded.push(...batch.loaded);
    failed.push(...batch.failed);
    cb.onBatch?.(batch);
  };

  await Promise.allSettled(tier.assets.map(async asset => {
    try {
      const gltf = await fetchAsset(asset);
      if (!gltf) return;
      if (!isCurrent()) {
        disposeAssetRoots([gltf.scene, ...gltf.scenes]);
        return;
      }
      staged.push({ id: asset.id, gltf });
    } catch (error) {
      if (!isCurrent()) return;
      failures.push(asset.id);
      cb.onFail(asset.id, error);
    }
    if (tier.blocksInteractive && timer === undefined) timer = setTimeout(flush, 90);
  }));
  clearTimeout(timer);
  flush();
  return isCurrent() ? { loaded, failed } : { loaded: [], failed: [] };
}
