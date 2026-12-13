"use client";
/* eslint-disable react-hooks/immutability -- `HouseRuntime` is a deliberately mutable,
   non-reactive box handed around by context (see `src/house/runtime.ts`): the imperative layer
   publishes its handles onto it and React never re-renders because of it. The React Compiler
   rule assumes a hook's return value is immutable, which is precisely the assumption this
   design breaks on purpose — the alternative is putting `Object3D`s in React state. */
/**
 * The imperative subtree: it owns the scene index, the clipping planes, the loader, the picker and
 * the overlay layers, and it is the only place that adds loaded GLB roots to the scene.
 *
 * Loaded roots go to `scene.add(root)` directly, **not** through `<primitive object={root} />`.
 * Consequences, all deliberate: R3F's event system never traverses ~400 objects on a pointer move,
 * there is exactly one picking implementation (ours, clip-aware), and React never reconciles the
 * shell. R3F still owns the render loop, camera, controls, lights and the marker/route layers.
 */
import { useVentilationFeedback } from "./VentilationFeedbackContext";
import type { VentilationFeedback } from "@/domain/ventilationFeedback";
import { pickFurnishingBody, selectFurnishing } from "../scene/furnishingSelection";
import { pickEquipmentBody } from "../scene/objectPlacement";
import { useEffect, useRef, type RefObject } from "react";
import type { Scene, WebGLRenderer } from "three";
import { useFrame, useThree } from "@react-three/fiber";
import { groupsOf } from "@/house/model/explodeGroups";
import { OVERVIEW_PRESET } from "@/house/model/visibilityPlan";
import { ClipGroups } from "@/house/scene/clipGroups";
import { disposeViewer } from "@/house/scene/dispose";
import { Highlighter, highlightTargets } from "@/house/scene/highlight";
import { loadTier, planTiers, scanTier, structureTier, type LoadCallbacks, type Tier } from "@/house/scene/loadAssets";
import { MarkerLayer } from "@/house/scene/markers";
import { auditMaterials } from "@/house/scene/materialAudit";
import { CLICK_SLOP_MOUSE, CLICK_SLOP_TOUCH, Picker, type PickResult } from "@/house/scene/picker";
import { RouteLayer } from "@/house/scene/routes";
import { SurfaceFinishes } from "@/house/scene/surfaceFinishes";
import { createSceneIndex, indexAsset, makeNonPickable, type SceneIndex } from "@/house/scene/SceneIndex";
import type { LoadPhase, Selection } from "@/house/model/types";
import { baseSelect, type HouseRuntime } from "@/house/runtime";
import type { ManifestIndex } from "@/house/model/manifestIndex";
import { useHouseRuntime, useHouseStore } from "../hooks/useHouseStore";
import { useIsPhone, useIsTouch, useReducedMotion } from "../hooks/useReducedMotion";
import { usePaletteSync } from "../hooks/usePaletteSync";
import { useDetectionGuide } from "../hooks/useDetectionGuide";
import { useEquipmentLights } from "../hooks/useEquipmentLights";
import { useSceneSync } from "../hooks/useSceneSync";
import { installTestHook } from "../test/testHook";

export function airMotionRate(feedback: VentilationFeedback): number {
  if (feedback.status === "illustrative") return 1;
  return feedback.status === "live" ? feedback.percentage / 100 : 0;
}

export function SceneRoot() {
  const runtime = useHouseRuntime();
  const scene = useThree((s) => s.scene);
  const gl = useThree((s) => s.gl);
  const camera = useThree((s) => s.camera);
  const invalidate = useThree((s) => s.invalidate);
  const phase = useHouseStore((s) => s.phase);
  const packageFailed = phase === "failed";
  const fingerprint = useHouseStore((s) => s.fingerprint);
  const structureLayer = useHouseStore((s) => s.layers.structure);
  const scanLayer = useHouseStore((s) => s.layers.scanReferences);
  const phone = useIsPhone();
  const touch = useIsTouch();

  const tokenRef = useRef(0);

  // ---- invalidate plumbing ---------------------------------------------
  useEffect(() => {
    runtime.scene = scene;
    runtime.canvasEl = gl.domElement;
    runtime.gl = gl;
    runtime.camera3d = camera;
    runtime.invalidate = () => {
      runtime.invalidateCount++;
      invalidate();
    };
    return () => {
      runtime.occlusion.dispose();
      runtime.scene = null;
      runtime.canvasEl = null;
      runtime.gl = null;
      runtime.camera3d = null;
      runtime.invalidate = () => {};
    };
  }, [runtime, scene, gl, camera, invalidate]);

  // ---- selection path --------------------------------------------------
  useEffect(() => {
    runtime.select = (selection: Selection | null, opts) => {
      const index = runtime.index;
      const clip = runtime.clip;
      // Paint the acknowledgement synchronously, before React hears about it: the visual feedback
      // is then bounded by one frame rather than by however long the inspector takes to render.
      if (index && clip && runtime.highlighter) {
        const targets = highlightTargets(index, selection);
        runtime.highlighter.set(index, clip, targets.ids, null, {
          intensity: targets.intensity,
          primary: targets.primary,
        });
        runtime.invalidate();
      }
      const state = runtime.store.getState();
      state.setSelection(selection);
      if (selection === null || opts?.frame || opts?.focus) {
        state.setFocusSelection(selection);
        if (selection && !state.wallModeExplicit)
          state.setWallMode(selection.kind === "building" ? "closed" : "contextual", false);
      }
      if (opts?.frame) void runtime.camera?.frameSelection();
    };
    return () => {
      // Back to the store-only path, so the tree and the inspector keep working.
      runtime.select = baseSelect(runtime);
    };
  }, [runtime]);

  // ---- scene construction ---------------------------------------------
  useEffect(() => {
    const manifest = runtime.manifest;
    if (!manifest) return;

    const index = createSceneIndex(manifest);
    const clip = new ClipGroups(groupsOf(manifest));
    const highlighter = new Highlighter(scene);
    const markers = new MarkerLayer(index, clip);
    const routes = new RouteLayer(index, clip);
    const finishes = new SurfaceFinishes(runtime.store.getState, () => runtime.invalidate(), gl.capabilities.getMaxAnisotropy());
    runtime.surfaceFinishes = finishes;
    const offFinishes = runtime.store.subscribe((s, prev) => {
      if (s.finishes !== prev.finishes || s.enhancedRendering !== prev.enhancedRendering ||
          s.performanceMode !== prev.performanceMode || s.immersiveMode !== prev.immersiveMode ||
          s.immersiveLowDetail !== prev.immersiveLowDetail) finishes.sync();
    });

    scene.add(index.overlay.root);
    runtime.index = index;
    runtime.clip = clip;
    runtime.highlighter = highlighter;
    runtime.picker = new Picker();
    runtime.markers = markers;
    runtime.routes = routes;
    runtime.materialAudits = [];

    return () => {
      offFinishes();
      finishes.dispose();
      runtime.surfaceFinishes = undefined;
      highlighter.dispose();
      markers.dispose();
      routes.dispose();
      disposeViewer(index, scene);
      runtime.index = null;
      runtime.clip = null;
      runtime.highlighter = null;
      runtime.picker = null;
      runtime.markers = null;
      runtime.routes = null;
    };
  }, [runtime, scene, fingerprint, gl]);

  useEffect(() => { runtime.surfaceFinishes?.sync(phone); }, [runtime, phone, fingerprint, gl]);

  // ---- tiered loading --------------------------------------------------
  useEffect(() => {
    const manifest = runtime.manifest;
    const index = runtime.index;
    const clip = runtime.clip;
    if (!manifest || !index || !clip || !fingerprint || packageFailed) return;

    const controller = new AbortController();
    // React 19 StrictMode double-mounts this effect; the token makes a late `onAsset` from the
    // first mount dispose its root instead of doubling the scene.
    const token = ++tokenRef.current;
    const store = runtime.store;
    const callbacks = assetCallbacks(runtime, scene, index, clip);
    const currentToken = () => store.getState().fingerprint === fingerprint ? tokenRef.current : -1;
    const stale = () => controller.signal.aborted || currentToken() !== token;

    void (async () => {
      // The canvas can remount while the workspace retains its store and package fingerprint.
      store.getState().beginAssetLoad();
      const tiers = planTiers(manifest);
      const ctx = {
        base: runtime.base,
        fingerprint,
        signal: controller.signal,
        token,
        currentToken,
      };

      const first = tiers[0];
      if (first) {
        const result = await loadTier(first, ctx, callbacks);
        if (stale()) return;
        if (result.loaded.length === 0 && first.assets.length > 0) {
          store.getState().setFatal("tier0_failed", "None of the shell assets could be loaded.");
          return;
        }
        // Interactive the moment the shell is indexed, coloured and framed.
        store.getState().applyOverview();
        // Start at the intended pose. Flying in from the camera's temporary mount
        // position churns render targets while the first textures are arriving.
        void runtime.camera?.overview({ immediate: true });
        store.getState().setPhase(result.failed.length ? "degraded" : "interactive");
      }

      for (const tier of tiers.slice(1)) {
        if (stale()) return;
        if (tier.assets.length === 0) continue;
        if (store.getState().phase !== "degraded") store.getState().setPhase("enriching");
        await loadTier(tier, ctx, callbacks);
      }
      if (stale()) return;
      if (store.getState().phase !== "degraded") store.getState().setPhase("ready");
    })();

    return () => {
      controller.abort();
    };
  }, [runtime, scene, gl, fingerprint, packageFailed]);

  // Optional tiers each have one owner. Turning Scan off never cancels a Structure transfer.
  const optionalReady = !phone && canLoadOptionalTier(phase);
  useOptionalTier(runtime, scene, gl, fingerprint, tokenRef, optionalReady && structureLayer, "structure", structureTier);
  useOptionalTier(runtime, scene, gl, fingerprint, tokenRef, optionalReady && scanLayer, "scanReferences", scanTier);

  // ---- pointer handling ------------------------------------------------
  useEffect(() => {
    const el = gl.domElement;
    const down = { x: 0, y: 0, id: -1, moved: false };
    const slop = touch ? CLICK_SLOP_TOUCH : CLICK_SLOP_MOUSE;
    let hoverFrame: number | undefined;
    let hoverX = 0, hoverY = 0;
    const cancelHover = () => {
      if (hoverFrame !== undefined) cancelAnimationFrame(hoverFrame);
      hoverFrame = undefined;
    };

    const onPointerDown = (event: PointerEvent) => {
      cancelHover();
      if (runtime.store.getState().immersiveMode) return;
      if (event.button !== 0 || event.shiftKey || runtime.store.getState().cameraOverride) { down.id = -1; return; }
      down.x = event.clientX;
      down.y = event.clientY;
      down.id = event.pointerId;
      down.moved = false;
    };

    const refreshHover = () => {
      hoverFrame = undefined;
      const state = runtime.store.getState();
      if (state.immersiveMode || down.id !== -1) return;
      if (state.tool !== "select" && state.tool !== "orbit") {
        if (state.hover) state.setHover(null);
        return;
      }
      const index = runtime.index;
      const clip = runtime.clip;
      const picker = runtime.picker;
      if (!index || !clip || !picker) return;
      const hit = picker.pick(hoverX, hoverY, el.getBoundingClientRect(), camera, index, clip);
      const body = pickEquipmentBody(runtime, hoverX, hoverY);
      const next: Selection | null = body && (!hit || body.distance < hit.distance) ? { kind: "equipment", id: body.id } : hoverSelectionOf(hit);
      if (!sameSelection(state.hover, next)) state.setHover(next);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (runtime.store.getState().immersiveMode) return;
      if (down.id === event.pointerId) {
        if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > slop) down.moved = true;
        return;
      }
      if (touch) return;
      hoverX = event.clientX;
      hoverY = event.clientY;
      hoverFrame ??= requestAnimationFrame(refreshHover);
    };

    const onPointerUp = (event: PointerEvent) => {
      if (runtime.store.getState().immersiveMode) return;
      if (down.id !== event.pointerId) return;
      const dragged = down.moved;
      down.id = -1;
      if (dragged) return;

      const index = runtime.index;
      const clip = runtime.clip;
      const picker = runtime.picker;
      if (!index || !clip || !picker) return;
      const hit = picker.pick(
        event.clientX,
        event.clientY,
        el.getBoundingClientRect(),
        camera,
        index,
        clip,
        { touch },
      );
      runtime.lastPick = hit;

      // While the place tool owns the button, a click is aiming, not picking. Without this the
      // same click both positioned the thing and re-selected whatever surface was under it, so
      // saving left the wall selected instead of the equipment just placed.
      const state = runtime.store.getState();
      if (state.furnishingsEditing || state.editing || state.routeDraft) return;

      const body = pickEquipmentBody(runtime, event.clientX, event.clientY);
      const selected: Selection | null = body && (!hit || body.distance < hit.distance) ? { kind: "equipment", id: body.id } : selectionOf(hit, state.selection);
      if (state.tool === "pan" || state.cameraOverride || state.tool === "place") return;
      const furnishing = pickFurnishingBody(runtime, event.clientX, event.clientY);
      if (furnishing && furnishing.distance < (hit?.distance ?? Infinity) && furnishing.distance < (body?.distance ?? Infinity)) {
        selectFurnishing(runtime, furnishing.id);
        return;
      }
      selectFurnishing(runtime, null);
      runtime.select(selected);
    };

    const onDoubleClick = () => {
      if (runtime.store.getState().immersiveMode) return;
      const state = runtime.store.getState();
      if (state.tool === "pan" || state.cameraOverride || state.tool === "place" || state.furnishingsEditing || state.editing) return;
      void runtime.camera?.frameSelection();
    };

    const onPointerLeave = () => {
      cancelHover();
      runtime.store.getState().setHover(null);
    };

    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointerleave", onPointerLeave);
    el.addEventListener("dblclick", onDoubleClick);
    return () => {
      cancelHover();
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("pointerleave", onPointerLeave);
      el.removeEventListener("dblclick", onDoubleClick);
    };
  }, [runtime, gl, camera, touch]);

  useSceneSync();
  useEquipmentLights();
  const reducedMotion = useReducedMotion();
  const showRouteFlow = useHouseStore((s) => s.showRouteFlow);
  const { supply, extract } = useVentilationFeedback();
  const supplyRate = airMotionRate(supply);
  const extractRate = airMotionRate(extract);
  useEffect(() => {
    const wake = () => runtime.invalidate();
    document.addEventListener("visibilitychange", wake);
    wake();
    return () => document.removeEventListener("visibilitychange", wake);
  }, [runtime, reducedMotion, showRouteFlow, supplyRate, extractRate]);
  useFrame((_, delta) => {
    const { renovationDate, performanceMode } = runtime.store.getState();
    const allowMotion = showRouteFlow && !reducedMotion && !document.hidden &&
      !performanceMode && renovationDate === null;
    if (runtime.routes?.tick(delta, allowMotion, { supply: supplyRate, extract: extractRate })) runtime.invalidate();
  });
  useDetectionGuide();
  // The scene's own chrome colours (selection, markers, routes) follow the theme.
  usePaletteSync();

  // ---- the test hook, gated at build time -----------------------------
  useEffect(() => installTestHook(runtime, camera), [runtime, camera]);

  // The overview preset is applied once the shell is in; keeping it here documents the contract
  // that `interactive` implies "colours applied and the overview pose set".
  useEffect(() => {
    if (phase === "interactive") runtime.invalidate();
  }, [phase, runtime]);

  return null;
}

function assetCallbacks(runtime: HouseRuntime, scene: Scene, index: SceneIndex, clip: ClipGroups): LoadCallbacks {
  const store = runtime.store;
  return {
    onAsset(assetId, root, scenes) {
      const entry = indexAsset(index, assetId, root, scenes);
      scene.add(root);
      runtime.materialAudits.push(auditMaterials(entry));
      for (const mesh of entry.meshes) {
        const sid = index.meshSurfaceId.get(mesh);
        if (sid) clip.attach(mesh, index.clipGroupOf.get(sid) ?? "site", sid);
      }
      if (entry.edges) clip.attach(entry.edges, index.clipGroupOf.get(assetId) ?? "site");
      if (index.manifest.assets.get(assetId)?.kind === "scan-reference") makeNonPickable(entry);
      runtime.surfaceFinishes?.add(index, entry);
    },
    onFail(assetId, error) {
      console.warn(`[house] asset ${assetId} failed to load`, error);
    },
    onBatch({ loaded, failed }) {
      store.getState().publishAssetResults(loaded, failed);
      if (loaded.length > 0) runtime.invalidate();
    },
  };
}

function canLoadOptionalTier(phase: LoadPhase) {
  return phase === "interactive" || phase === "enriching" || phase === "ready" || phase === "degraded";
}

function useOptionalTier(
  runtime: HouseRuntime,
  scene: Scene,
  gl: WebGLRenderer,
  fingerprint: string | null,
  tokenRef: RefObject<number>,
  enabled: boolean,
  layer: "structure" | "scanReferences",
  makeTier: (manifest: ManifestIndex) => Tier,
) {
  useEffect(() => {
    const { manifest, index, clip } = runtime;
    if (!enabled || !manifest || !index || !clip || !fingerprint
        || !canLoadOptionalTier(runtime.store.getState().phase)) return;
    const tier = makeTier(manifest);
    const assets = tier.assets.filter((asset) => !index.assets.has(asset.id));
    if (assets.length === 0) return;

    const controller = new AbortController();
    const token = tokenRef.current;
    void loadTier({ ...tier, assets }, {
      base: runtime.base,
      fingerprint,
      signal: controller.signal,
      token,
      currentToken: () => {
        const state = runtime.store.getState();
        return state.fingerprint === fingerprint && state.layers[layer] && canLoadOptionalTier(state.phase)
          ? tokenRef.current : -1;
      },
    }, assetCallbacks(runtime, scene, index, clip));
    return () => controller.abort();
  }, [runtime, scene, gl, fingerprint, tokenRef, enabled, layer, makeTier]);
}

export { OVERVIEW_PRESET };

function selectionOf(
  hit: Pick<PickResult, "surfaceId" | "roomId" | "elementId" | "object"> | null,
  current: Selection | null,
): Selection | null {
  if (!hit) return null;
  if (typeof hit.object.userData.vhPlacementId === "string") return { kind: "equipment", id: hit.object.userData.vhPlacementId };
  // Clicking a room's face selects the room; clicking it again drills into the surface.
  if (hit.roomId && !(current?.kind === "room" && current.id === hit.roomId))
    return { kind: "room", id: hit.roomId };
  if (hit.surfaceId) return { kind: "surface", id: hit.surfaceId };
  if (hit.elementId) return { kind: "element", id: hit.elementId };
  return null;
}

function hoverSelectionOf(
  hit: Pick<PickResult, "surfaceId" | "roomId" | "object"> | null,
): Selection | null {
  if (!hit) return null;
  if (typeof hit.object.userData.vhPlacementId === "string") return { kind: "equipment", id: hit.object.userData.vhPlacementId };
  if (hit.surfaceId) return { kind: "surface", id: hit.surfaceId };
  if (hit.roomId) return { kind: "room", id: hit.roomId };
  return null;
}

function sameSelection(a: Selection | null, b: Selection | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.id === b.id;
}
