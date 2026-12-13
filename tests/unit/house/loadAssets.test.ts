import { readFileSync } from "node:fs";
import path from "node:path";
import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import { createSceneIndex, indexAsset } from "@/house/scene/SceneIndex";
import { disposeViewer } from "@/house/scene/dispose";
import { assetUrl, loadTier, planTiers, scanTier, structureTier, type Tier } from "@/house/scene/loadAssets";
import { createHouseStore } from "@/house/store/createHouseStore";
import { FIXTURE_DIR, loadManifest } from "./glb";

const base = "/api/house-model/fixture-house";
const fingerprint = "fixture-v1";
const shell: Tier = {
  name: "shell",
  assets: [{ id: "fixture-lower", path: "assets/fixture-lower.glb", kind: "shell", loadByDefault: true }],
  blocksInteractive: true,
};

function fixtureResponse() {
  const bytes = new Uint8Array(readFileSync(path.join(FIXTURE_DIR, "assets/fixture-lower.glb")));
  return new Response(bytes);
}

function callbacks() {
  return { onAsset: vi.fn(), onFail: vi.fn(), onProgress: vi.fn(), onBatch: vi.fn() };
}

class FixtureBitmap {
  close = vi.fn();
}

function texturedAsset() {
  vi.stubGlobal("ImageBitmap", FixtureBitmap);
  const bitmap = new FixtureBitmap();
  const map = new THREE.Texture(bitmap as unknown as ImageBitmap);
  const secondMap = map.clone(); // GLTF texture transforms can share the decoded bitmap.
  const material = new THREE.MeshStandardMaterial({ map });
  const secondMaterial = new THREE.MeshStandardMaterial({ map: secondMap });
  const geometry = new THREE.BoxGeometry();
  const root = new THREE.Group();
  const secondary = new THREE.Group();
  const mesh = new THREE.Mesh(geometry, material);
  root.add(mesh, new THREE.Mesh(geometry, material));
  secondary.add(new THREE.Mesh(geometry, secondMaterial));
  return { root, secondary, mesh, geometry, material, secondMaterial, map, secondMap, bitmap };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("package tier loading", () => {
  it("publishes a quick shell as a single scene update, including isolated failures", async () => {
    const pending = Promise.withResolvers<Response>();
    const parsed = Promise.withResolvers<void>();
    const root = new THREE.Group();
    vi.spyOn(GLTFLoader.prototype, "parseAsync").mockImplementation(async () => {
      parsed.resolve();
      return { scene: root, scenes: [root] } as GLTF;
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(fixtureResponse()).mockReturnValueOnce(pending.promise));
    const tier: Tier = { ...shell, assets: [...shell.assets, { ...shell.assets[0]!, id: "fixture-broken" }] };
    const cb = callbacks();
    const scene = new THREE.Scene();
    cb.onAsset.mockImplementation((_id, root: THREE.Group) => scene.add(root));
    const store = createHouseStore();
    cb.onBatch.mockImplementation(({ loaded, failed }) => {
      expect(scene.children).toEqual([root]);
      store.getState().publishAssetResults(loaded, failed);
    });
    const update = vi.fn();
    store.subscribe(update);
    const task = loadTier(tier, { base, fingerprint, signal: new AbortController().signal, token: 1, currentToken: () => 1 }, cb);

    await parsed.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(scene.children).toEqual([]);
    expect(update).not.toHaveBeenCalled();
    pending.resolve(new Response(null, { status: 503 }));

    const result = { loaded: ["fixture-lower"], failed: ["fixture-broken"] };
    await expect(task).resolves.toEqual(result);
    expect(cb.onBatch).toHaveBeenCalledExactlyOnceWith(result);
    expect(update).toHaveBeenCalledOnce();
    expect(store.getState()).toMatchObject({ loadedAssetIds: result.loaded, failedAssetIds: result.failed });
  });

  it("shows a partial shell during a slow transfer, then flushes the remainder immediately", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = Promise.withResolvers<Response>();
      vi.spyOn(GLTFLoader.prototype, "parseAsync").mockImplementation(async () => {
        const scene = new THREE.Group();
        return { scene, scenes: [scene] } as GLTF;
      });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(fixtureResponse()).mockReturnValueOnce(pending.promise));
      const tier = { ...shell, assets: [...shell.assets, { ...shell.assets[0]!, id: "fixture-slow" }] };
      const cb = callbacks();
      const task = loadTier(tier, { base, fingerprint, signal: new AbortController().signal, token: 1, currentToken: () => 1 }, cb);
      await new Promise<void>(resolve => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(100);
      expect(cb.onBatch).toHaveBeenCalledExactlyOnceWith({ loaded: ["fixture-lower"], failed: [] });
      pending.resolve(fixtureResponse());
      await expect(task).resolves.toEqual({ loaded: ["fixture-lower", "fixture-slow"], failed: [] });
      expect(cb.onBatch).toHaveBeenLastCalledWith({ loaded: ["fixture-slow"], failed: [] });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("disposes a root staged before the optional layer was turned off", async () => {
    const pending = Promise.withResolvers<Response>();
    const parsed = Promise.withResolvers<void>();
    const { root, secondary, geometry, bitmap } = texturedAsset();
    const disposed = vi.spyOn(geometry, "dispose");
    vi.spyOn(GLTFLoader.prototype, "parseAsync").mockImplementation(async () => {
      parsed.resolve();
      return { scene: root, scenes: [root, secondary] } as GLTF;
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(fixtureResponse()).mockReturnValueOnce(pending.promise));
    const tier: Tier = { ...shell, name: "structure", assets: [...shell.assets, { ...shell.assets[0]!, id: "fixture-beam" }] };
    const cb = callbacks();
    let token = 1;
    const task = loadTier(tier, { base, fingerprint, signal: new AbortController().signal, token, currentToken: () => token }, cb);

    await parsed.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    token++;
    pending.resolve(new Response(null, { status: 503 }));

    await expect(task).resolves.toEqual({ loaded: [], failed: [] });
    expect(cb.onAsset).not.toHaveBeenCalled();
    expect(cb.onFail).not.toHaveBeenCalled();
    expect(cb.onBatch).not.toHaveBeenCalled();
    expect(disposed).toHaveBeenCalledOnce();
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it("aborts the first transfer without cancelling a replacement for the same URL", async () => {
    const first = new AbortController();
    const second = new AbortController();
    let token = 1;
    const fetchAsset = vi.fn<typeof fetch>()
      .mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      }))
      .mockResolvedValueOnce(fixtureResponse());
    vi.stubGlobal("fetch", fetchAsset);
    const old = callbacks();
    const next = callbacks();
    const start = (signal: AbortSignal, cb: ReturnType<typeof callbacks>) =>
      loadTier(shell, { base, fingerprint, signal, token, currentToken: () => token }, cb);

    const departed = start(first.signal, old);
    token++;
    const replacement = start(second.signal, next);
    first.abort();

    expect(fetchAsset.mock.calls).toEqual([
      [assetUrl(base, "fixture-lower", fingerprint), { credentials: "same-origin", signal: first.signal }],
      [assetUrl(base, "fixture-lower", fingerprint), { credentials: "same-origin", signal: second.signal }],
    ]);
    await expect(departed).resolves.toEqual({ loaded: [], failed: [] });
    await expect(replacement).resolves.toEqual({ loaded: ["fixture-lower"], failed: [] });
    expect(old.onAsset).not.toHaveBeenCalled();
    expect(old.onFail).not.toHaveBeenCalled();
    expect(old.onProgress).not.toHaveBeenCalled();
    expect(next.onAsset).toHaveBeenCalledOnce();
    expect(next.onFail).not.toHaveBeenCalled();
    const root = next.onAsset.mock.calls[0]?.[1] as THREE.Group;
    const index = createSceneIndex(buildManifestIndex(loadManifest(FIXTURE_DIR)));
    indexAsset(index, "fixture-lower", root);
    disposeViewer(index, null);
  });

  it("disposes all stale parsed scenes and their shared package images without publishing them", async () => {
    const gltf = Promise.withResolvers<GLTF>();
    const started = Promise.withResolvers<void>();
    const parse = vi.spyOn(GLTFLoader.prototype, "parseAsync").mockImplementation(() => {
      started.resolve();
      return gltf.promise;
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(fixtureResponse()));
    let current = 1;
    const controller = new AbortController();
    const cb = callbacks();
    const task = loadTier(shell, { base, fingerprint, signal: controller.signal, token: 1, currentToken: () => current }, cb);
    await started.promise;
    current++; // The store has changed fingerprints, before the effect gets to abort.
    const { root, secondary, geometry, material, secondMaterial, map, secondMap, bitmap } = texturedAsset();
    const disposals = [geometry, material, secondMaterial, map, secondMap].map((resource) => vi.spyOn(resource, "dispose"));
    gltf.resolve({ scene: root, scenes: [root, secondary] } as GLTF);

    expect(parse).toHaveBeenCalledWith(expect.any(ArrayBuffer), `${base}/assets/`);
    await expect(task).resolves.toEqual({ loaded: [], failed: [] });
    expect(cb.onAsset).not.toHaveBeenCalled();
    expect(cb.onFail).not.toHaveBeenCalled();
    for (const dispose of disposals) expect(dispose).toHaveBeenCalledOnce();
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it("suppresses late HTTP failures and isolates failures in the active tier", async () => {
    const oldResponse = Promise.withResolvers<Response>();
    const fetchAsset = vi.fn<typeof fetch>()
      .mockReturnValueOnce(oldResponse.promise)
      .mockResolvedValueOnce(fixtureResponse())
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchAsset);
    const cb = callbacks();
    let token = 1;
    const signal = new AbortController().signal;
    const old = loadTier(shell, { base, fingerprint, signal, token, currentToken: () => token }, cb);
    token++;
    oldResponse.resolve(new Response(null, { status: 409 }));
    const current: Tier = { ...shell, assets: [...shell.assets, { ...shell.assets[0]!, id: "fixture-broken" }] };
    await expect(old).resolves.toEqual({ loaded: [], failed: [] });
    await expect(loadTier(current, { base, fingerprint, signal, token, currentToken: () => token }, cb))
      .resolves.toEqual({ loaded: ["fixture-lower"], failed: ["fixture-broken"] });
    expect(cb.onFail).toHaveBeenCalledExactlyOnceWith("fixture-broken", expect.objectContaining({ message: expect.stringContaining("503") }));
    expect(cb.onAsset).toHaveBeenCalledOnce();
    const root = cb.onAsset.mock.calls[0]?.[1] as THREE.Group;
    const index = createSceneIndex(buildManifestIndex(loadManifest(FIXTURE_DIR)));
    indexAsset(index, "fixture-lower", root);
    disposeViewer(index, null);
  });

  it("stops publishing download progress when the optional layer becomes stale", async () => {
    const input = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const body = new ReadableStream<Uint8Array>({ start: input.resolve });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(body, {
      headers: { "content-length": "2" },
    })));
    const parse = vi.spyOn(GLTFLoader.prototype, "parseAsync");
    const cb = callbacks();
    const progressed = Promise.withResolvers<void>();
    cb.onProgress.mockImplementationOnce(() => progressed.resolve());

    let token = 1;
    const signal = new AbortController().signal;
    const task = loadTier(shell, { base, fingerprint, signal, token, currentToken: () => token }, cb);
    const wire = await input.promise;
    wire.enqueue(new Uint8Array([0]));
    await progressed.promise;
    token++;
    wire.enqueue(new Uint8Array([0]));
    wire.close();

    await expect(task).resolves.toEqual({ loaded: [], failed: [] });
    expect(cb.onProgress).toHaveBeenCalledExactlyOnceWith("fixture-lower", 1, 2);
    expect(parse).not.toHaveBeenCalled();
    expect(cb.onFail).not.toHaveBeenCalled();
  });

  it("plans each optional asset only through its own tier", () => {
    const manifest = loadManifest(FIXTURE_DIR);
    manifest.assets.push({ id: "fixture-beam", path: "assets/fixture-beam.glb", kind: "detail", loadByDefault: true });
    const source = manifest.elements[0]!;
    manifest.elements.push({
      ...source, id: "fixture-beam-element", kind: "beam",
      nodeRefs: [{ assetId: "fixture-beam", nodeName: "beam" }],
    });
    const index = buildManifestIndex(manifest);
    const defaultIds = planTiers(index).flatMap((tier) => tier.assets.map((asset) => asset.id));
    expect(defaultIds).not.toContain("fixture-beam");
    expect(defaultIds).not.toContain("fixture-scan");
    expect(structureTier(index).assets.map((asset) => asset.id)).toContain("fixture-beam");
    expect(scanTier(index).assets.map((asset) => asset.id)).toContain("fixture-scan");
  });
});

describe("package asset ownership", () => {
  it("releases unreachable package and additional scene resources without freeing a borrowed material", () => {
    const scene = new THREE.Scene();
    const index = createSceneIndex(buildManifestIndex(loadManifest(FIXTURE_DIR)));
    const { root, secondary, mesh, geometry, material, secondMaterial, map, secondMap, bitmap } = texturedAsset();
    scene.add(root);
    indexAsset(index, "fixture-lower", root, [root, secondary]);
    const borrowed = new THREE.MeshStandardMaterial();
    const xrDispose = vi.spyOn(borrowed, "dispose");
    mesh.material = borrowed;
    const owned = [geometry, material, secondMaterial, map, secondMap].map((resource) => vi.spyOn(resource, "dispose"));

    disposeViewer(index, scene);

    expect(scene.children).not.toContain(root);
    for (const dispose of owned) expect(dispose).toHaveBeenCalledOnce();
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(xrDispose).not.toHaveBeenCalled();
  });

  it("keeps loaded and failed flags scoped to the current package revision", () => {
    const index = buildManifestIndex(loadManifest(FIXTURE_DIR));
    const store = createHouseStore();
    const loadedPackage = {
      modelId: index.manifest.modelId, fingerprint, index,
      diagnostics: [], issues: [], missingAssetIds: [], tier0AssetIds: [],
    };
    store.getState().setPackage(loadedPackage);
    store.getState().publishAssetResults([], ["fixture-lower"]);
    store.getState().publishAssetResults(["fixture-lower"], []);
    expect(store.getState().failedAssetIds).toEqual([]);
    store.getState().publishAssetResults([], ["fixture-upper"]);
    store.getState().setPackage({ ...loadedPackage, fingerprint: "fixture-v2" });
    expect(store.getState().loadedAssetIds).toEqual([]);
    expect(store.getState().failedAssetIds).toEqual([]);
  });

  it("publishes the same loaded ids again when a new scene uses the same package", () => {
    const store = createHouseStore();
    store.getState().publishAssetResults(["fixture-lower"], ["fixture-upper"]);
    const onLoaded = vi.fn();
    store.subscribe((state) => state.loadedAssetIds, onLoaded);

    store.getState().beginAssetLoad();
    expect(store.getState()).toMatchObject({ phase: "loading", loadedAssetIds: [], failedAssetIds: [] });
    store.getState().publishAssetResults(["fixture-lower"], []);
    store.getState().publishAssetResults(["fixture-lower"], []);

    expect(onLoaded.mock.calls).toEqual([
      [[], ["fixture-lower"]],
      [["fixture-lower"], []],
    ]);
  });
});
