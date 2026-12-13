"use client";
/* eslint-disable react-hooks/immutability -- The imperative scene runtime owns light objects. */
import { useEffect, useRef } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import * as THREE from "three";
import { detailedLightBudget, detailedLightHardwareLimit, SINGLE_PASS_LIGHT_MAX } from "../model/detailedLightBudget";
import { clipGroupOf } from "../model/explodeGroups";
import {
  isSpotlightSymbol,
  lightAppearance,
  lightDirection,
  lightSourcePosition,
  placementLightEntity,
  whiteLightTemperature,
} from "../model/equipmentLight";
import { isLedBar, ledLength, ledSource } from "../model/equipmentOptics";
import { focusContextFor } from "../model/focusContext";
import { fixtureLightOptics } from "../model/lightProfiles";
import { BatchedLighting } from "../scene/batchedLighting";
import { DetailedLightTrial } from "../scene/detailedLightTrial";
import { defaultSymbol, isPlacementSymbol } from "../scene/symbols";
import { isVisibleUp } from "../scene/applyVisibility";
import {
  EquipmentLightLayer,
  LIGHT_FADE_SECONDS,
  prepareEquipmentLightSurfaces,
  type EquipmentLightSpec,
} from "../scene/equipmentLights";
import {
  createEquipmentLightProjectionCache,
  projectOverflowLight,
} from "../scene/equipmentLightProjection";
import { entityStateKey, haStore, readEntityState, readingConnection, type EntityState } from "../store/haStore";
import { useHouseRuntime } from "./useHouseStore";
import type { HouseStore } from "../store/createHouseStore";

const FOCUSED_SHADOW_LIMIT = 4;

function lightSettingsChanged(next: HouseStore, previous: HouseStore): boolean {
  return next.placements !== previous.placements || next.editing !== previous.editing ||
    next.selection !== previous.selection || next.focusSelection !== previous.focusSelection ||
    next.routeDraft !== previous.routeDraft || next.layers !== previous.layers ||
    next.activeFloorId !== previous.activeFloorId || next.cut !== previous.cut ||
    next.explode !== previous.explode || next.roofVisible !== previous.roofVisible ||
    next.ceilingsVisible !== previous.ceilingsVisible || next.wallMode !== previous.wallMode ||
    next.viewMode !== previous.viewMode || next.enhancedRendering !== previous.enhancedRendering ||
    next.immersiveMode !== previous.immersiveMode || next.immersiveLowDetail !== previous.immersiveLowDetail ||
    next.detailedLightAll !== previous.detailedLightAll ||
    next.detailedLightExperimental !== previous.detailedLightExperimental ||
    next.illumination.softShadows !== previous.illumination.softShadows;
}

function sameLightOutput(a: EntityState | undefined, b: EntityState | undefined, enhanced: boolean): boolean {
  if (a === b) return true;
  const left = a && lightAppearance(a, enhanced);
  const right = b && lightAppearance(b, enhanced);
  if (!left || !right) return !left && !right;
  return left.intensity === right.intensity &&
    left.color.every((channel, index) => channel === right.color[index]) &&
    (!enhanced || Boolean(a && b && whiteLightTemperature(a) === whiteLightTemperature(b)));
}

export function useEquipmentLights() {
  const runtime = useHouseRuntime();
  const scene = useThree((s) => s.scene);
  const gl = useThree((s) => s.gl);
  const refresh = useRef<(() => void) | null>(null);
  const lastOcclusionRevision = useRef(-1);
  const preparedIndex = useRef<{ index: typeof runtime.index; assetCount: number }>({
    index: null,
    assetCount: -1,
  });
  const projectionCache = useRef<{
    index: typeof runtime.index;
    assetCount: number;
    offsetSignature: string;
    rays: ReturnType<typeof createEquipmentLightProjectionCache>;
  }>({ index: null, assetCount: -1, offsetSignature: "", rays: createEquipmentLightProjectionCache() });

  useEffect(() => {
    const layer = new EquipmentLightLayer(scene);
    const previousShadows = {
      enabled: gl.shadowMap.enabled,
      autoUpdate: gl.shadowMap.autoUpdate,
      type: gl.shadowMap.type,
    };
    gl.shadowMap.enabled = true;
    gl.shadowMap.autoUpdate = false;
    gl.shadowMap.type = THREE.PCFShadowMap;
    const phone = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 767px)") : null;
    runtime.equipmentLights = layer;
    if (!gl.extensions.has("EXT_color_buffer_float")) runtime.store.getState().setDetailedLightBatched(false);
    const batching = new BatchedLighting(gl, scene, () => ({
      enabled: runtime.store.getState().detailedLightBatched && !runtime.store.getState().performanceMode,
      size: runtime.store.getState().detailedLightHardwareMax,
      lights: layer.detailedLights,
      index: runtime.index,
    }));
    runtime.batchedLighting = batching;
    let requestedLimit = runtime.store.getState().detailedLightLimit;
    let budgetTimer: ReturnType<typeof setTimeout> | null = null;
    let shadowInputs: unknown[] = [];
    let activeFloor = runtime.store.getState().activeFloorId;
    let hardwareIndex: typeof runtime.index = null;
    let hardwareAssets = -1;
    let preparedAssets = new WeakSet<object>();
    let textureSlots = 3;
    let hardwareLimit = detailedLightHardwareLimit(gl.capabilities.maxTextures, gl.capabilities.maxVaryings);
    let batchRecovery: ReturnType<typeof setTimeout> | null = null;
    let finishRecovery: ReturnType<typeof setTimeout> | null = null;
    const watchedLights = new Set<string>();
    const previousShaderError = gl.debug.onShaderError;
    const previousShaderChecks = gl.debug.checkShaderErrors;
    const trial = new DetailedLightTrial(() => {
      requestedLimit = hardwareLimit;
      runtime.store.getState().setDetailedLightLimit(hardwareLimit);
      runtime.store.getState().setDetailedLightError(
        `WebGL rejected this detailed-light setting. Restored the recommended ${hardwareLimit}. Try a smaller increase.`,
      );
      update();
    });
    gl.debug.checkShaderErrors = true;
    gl.debug.onShaderError = (context, program, vertex, fragment) => {
      if (runtime.store.getState().enhancedRendering && context.getShaderSource(fragment)?.includes("vhFinishMap")) {
        finishRecovery ??= setTimeout(() => {
          finishRecovery = null;
          const state = runtime.store.getState();
          if (!state.enhancedRendering) return;
          state.setEnhancedRendering(false);
          state.setDetailedLightError("Enhanced rendering is unavailable on this renderer. Restored classic rendering.");
        }, 0);
        return;
      }
      if (runtime.store.getState().detailedLightBatched) {
        batchRecovery ??= setTimeout(() => {
          batchRecovery = null;
          requestedLimit = hardwareLimit;
          runtime.store.getState().setDetailedLightBatched(false);
          runtime.store.getState().setDetailedLightLimit(hardwareLimit);
          runtime.store.getState().setDetailedLightError("Batched lighting is unavailable on this renderer. Restored single-pass lighting.");
          update();
        }, 0);
      }
      if (trial.reject()) return;
      if (previousShaderError) previousShaderError(context, program, vertex, fragment);
      else console.error("Viewer shader failed", context.getProgramInfoLog(program));
    };
    const update = () => {
      const state = runtime.store.getState();
      lastOcclusionRevision.current = runtime.occlusionRevision;
      if (state.detailedLightBatched && !gl.extensions.has("EXT_color_buffer_float")) {
        state.setDetailedLightBatched(false);
        state.setDetailedLightError("Batched lighting needs floating-point render targets. Using single-pass lighting.");
        return;
      }
      const index = runtime.index;
      let surfacesChanged = false;
      if (hardwareIndex !== index || hardwareAssets !== (index?.assets.size ?? 0)) {
        // Assets only append during this scene's lifetime. Loading the site,
        // structure or a scan shouldn't rescan every material in the shell.
        if (hardwareIndex !== index) {
          preparedAssets = new WeakSet<object>();
          textureSlots = 3;
        }
        hardwareIndex = index;
        hardwareAssets = index?.assets.size ?? 0;
        preparedIndex.current = { index, assetCount: hardwareAssets };
        const fresh = index ? [...index.assets.values()].filter(asset => !preparedAssets.has(asset)) : [];
        if (index) surfacesChanged = prepareEquipmentLightSurfaces(index, fresh);
        for (const asset of fresh) {
          preparedAssets.add(asset);
          for (const mesh of asset.meshes) {
            for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
              textureSlots = Math.max(textureSlots, Object.values(material).filter((value) => value instanceof THREE.Texture).length + 1);
            }
          }
        }
        hardwareLimit = detailedLightHardwareLimit(gl.capabilities.maxTextures, gl.capabilities.maxVaryings, textureSlots);
        if (!state.detailedLightCapabilities || state.detailedLightCapabilities.textures !== gl.capabilities.maxTextures ||
            state.detailedLightCapabilities.varyings !== gl.capabilities.maxVaryings) {
          state.setDetailedLightCapabilities({ textures: gl.capabilities.maxTextures, varyings: gl.capabilities.maxVaryings });
        }
        if (state.detailedLightHardwareMax !== hardwareLimit) state.setDetailedLightHardwareMax(hardwareLimit);
      }
      const nextShadowInputs = [index, index?.assets.size, [...(index?.hiddenGroups ?? [])].sort().join(","),
        state.placements, state.editing, state.explode, state.layers, state.roofVisible, state.ceilingsVisible,
        state.detailedLightBatched, state.performanceMode, state.immersiveMode];
      const refreshOccluders = nextShadowInputs.some((value, i) => value !== shadowInputs[i]);
      shadowInputs = nextShadowInputs;
      if (refreshOccluders) {
        if (!state.detailedLightBatched || state.performanceMode || state.immersiveMode) layer.invalidateShadows();
        const sun = scene.getObjectByName("vh-daylight") as THREE.DirectionalLight | undefined;
        if (sun?.shadow) sun.shadow.needsUpdate = true;
      }
      const manifest = runtime.manifest;
      const ha = haStore.getState();
      const live = readingConnection(ha) === "open";
      const candidates: EquipmentLightSpec[] = [];
      let pointCount = 0, spotCount = 0;
      watchedLights.clear();
      if (index?.assets.size && manifest && state.layers.equipment && state.phase !== "loading") {
        for (const saved of state.placements) {
          const draft = state.editing?.placementId === saved.id ? state.editing : null;
          const p = draft ? { ...saved, position: draft.physical, rotationYDeg: draft.rotationYDeg, ledLengthM: draft.ledLengthM, lightAim: draft.lightAim, symbol: draft.symbol, floorId: draft.floorId, roomId: draft.roomId, surfaceId: draft.surfaceId, mount: draft.mount } : saved;
          const light = placementLightEntity(p.entityId, p.linkedEntities);
          if (!light) continue;
          const group = p.surfaceId ? clipGroupOf(manifest, p.surfaceId) : p.floorId;
          if (index.hiddenGroups.has(group)) continue;
          const nodes = index.floorNodes.get(group);
          if (nodes?.length && !nodes.some(isVisibleUp)) continue;
          const offset = runtime.offsets.get(group) ?? 0;
          if (runtime.clip && !runtime.clip.keeps(group, new THREE.Vector3(p.position[0], p.position[1] + offset, p.position[2]))) continue;
          const symbol = isPlacementSymbol(p.symbol) ? p.symbol : defaultSymbol({ category: p.category, entityId: p.entityId, mountKind: p.mount.kind, isOutdoor: !p.roomId });
          const spot = isSpotlightSymbol(symbol);
          if (spot) spotCount++; else pointCount++;
          watchedLights.add(entityStateKey(light));
          const entity = readEntityState(ha.entities, light);
          if (!entity || !live) continue;
          const appearance = lightAppearance(entity, state.enhancedRendering);
          if (!appearance || appearance.intensity <= 0) continue;
          const direction = lightDirection(symbol, p.lightAim, p.rotationYDeg);
          // Source follows the visible emitter, while the persisted coordinate remains its mount.
          const bar = isLedBar(symbol);
          const length = ledLength(p.ledLengthM);
          const source = bar ? ledSource(p.position, symbol, length, offset) :
            lightSourcePosition(p.position, symbol, p.rotationYDeg, offset);
          const optics = state.enhancedRendering
            ? fixtureLightOptics(p.lightProfile, spot, symbol, whiteLightTemperature(entity), length, p.rotationYDeg)
            : undefined;
          candidates.push({
            id: p.id, roomId: p.roomId ?? group, spot, position: source, direction, color: appearance.color,
            brightness: appearance.intensity * (!optics && bar ? length : 1),
            optics,
          });
        }
      }
      const selected = state.selection?.kind === "equipment" ? state.selection.id : null;
      const focusedRoom = state.enhancedRendering && manifest
        ? focusContextFor(manifest, state.focusSelection, id => state.placements.find(p => p.id === id),
          !state.editing && !state.routeDraft)?.roomId : null;
      candidates.sort((a, b) =>
        Number(b.id === selected) - Number(a.id === selected) ||
        Number(b.roomId === focusedRoom) - Number(a.roomId === focusedRoom) || a.id.localeCompare(b.id));
      const budget = detailedLightBudget(
        Math.min(
          state.detailedLightBatched && state.detailedLightAll ? pointCount + spotCount : requestedLimit,
          state.detailedLightBatched ? Infinity : state.detailedLightExperimental ? SINGLE_PASS_LIGHT_MAX : hardwareLimit,
          state.immersiveLowDetail ? 0 : state.immersiveMode ? Math.min(2, hardwareLimit) : state.performanceMode ? 2 : Infinity,
        ),
        pointCount, spotCount,
      );
      if (!trial.configure(budget.point, budget.spot, hardwareLimit, state.detailedLightExperimental && !state.detailedLightBatched)) return;
      const detailedIds = new Set([
        ...candidates.filter((candidate) => !candidate.spot).slice(0, budget.point),
        ...candidates.filter((candidate) => candidate.spot).slice(0, budget.spot),
      ].map((candidate) => candidate.id));
      if (state.enhancedRendering && !phone?.matches && !state.performanceMode && !state.immersiveMode &&
          gl.capabilities.maxTextureSize >= 1024 && gl.capabilities.maxCubemapSize >= 256) {
        candidates.filter(candidate => detailedIds.has(candidate.id) &&
          (candidate.id === selected || candidate.roomId === focusedRoom))
          .slice(0, FOCUSED_SHADOW_LIMIT)
          .forEach(candidate => { candidate.highResolutionShadow = true; });
      }
      const activeClip = runtime.clip;
      const overflow = candidates.length > detailedIds.size
        ? candidates.filter(candidate => !detailedIds.has(candidate.id)) : [];
      if (overflow.length && index) {
        // Moving an authored equipment body changes the nearest physical hit
        // just like an exploded floor. Visibility alone does not move a blocker.
        const offsetSignature = JSON.stringify([
          [...runtime.offsets], [...index.placementBodies.values()].map(({ pose }) => pose.matrixWorld.elements),
        ]);
        if (projectionCache.current.index !== index ||
            projectionCache.current.assetCount !== index.assets.size ||
            projectionCache.current.offsetSignature !== offsetSignature) {
          projectionCache.current = {
            index, assetCount: index.assets.size, offsetSignature, rays: createEquipmentLightProjectionCache(),
          };
        }
      }
      const projections = index && activeClip
        ? overflow.flatMap(candidate => projectOverflowLight(candidate, index, activeClip, projectionCache.current.rays)) : [];
      const changed = layer.set(
        candidates,
        budget,
        projections,
        state.illumination.softShadows,
      );
      // Geometry changes storeys in one step. Do not mix the departing floor's
      // lamps into the incoming frame or compile a temporary combined layout.
      // Normal HA events on the visible floor retain the short colour/level fades.
      if (activeFloor !== state.activeFloorId) {
        activeFloor = state.activeFloorId;
        if (changed) layer.tick(LIGHT_FADE_SECONDS);
      }
      if (layer.shadowsDirty || surfacesChanged || refreshOccluders) gl.shadowMap.needsUpdate = true;
      if (changed || surfacesChanged || refreshOccluders) {
        runtime.invalidate();
      }
    };
    refresh.current = update;
    update();
    phone?.addEventListener("change", update);
    const offStore = runtime.store.subscribe((next, previous) => {
      if (next.detailedLightBatched !== previous.detailedLightBatched || next.performanceMode !== previous.performanceMode) {
        // The renderer switches modes immediately: shrink its pool in the same store notification,
        // before any frame can send the previous multi-pass count through a single-pass shader.
        if (budgetTimer !== null) clearTimeout(budgetTimer);
        budgetTimer = null;
        requestedLimit = next.detailedLightLimit;
        update();
      } else if (next.detailedLightLimit !== previous.detailedLightLimit) {
        // Keep slider feedback immediate, but compile only the settled budget during a drag.
        if (budgetTimer !== null) clearTimeout(budgetTimer);
        budgetTimer = setTimeout(() => { budgetTimer = null; requestedLimit = runtime.store.getState().detailedLightLimit; update(); }, 180);
      } else if (lightSettingsChanged(next, previous) ||
          (next.phase === "loading") !== (previous.phase === "loading")) update();
    });
    const offHa = haStore.subscribe((next, previous) => {
      const connected = readingConnection(next) === "open";
      if (connected !== (readingConnection(previous) === "open")) {
        update();
      } else if (connected && next.entities !== previous.entities) {
        const enhanced = runtime.store.getState().enhancedRendering;
        for (const key of watchedLights) {
          if (sameLightOutput(next.entities[key], previous.entities[key], enhanced)) continue;
          update();
          break;
        }
      }
    });
    return () => {
      phone?.removeEventListener("change", update);
      trial.dispose();
      if (batchRecovery !== null) clearTimeout(batchRecovery);
      if (finishRecovery !== null) clearTimeout(finishRecovery);
      batching.dispose();
      runtime.batchedLighting = null;
      gl.debug.onShaderError = previousShaderError;
      gl.debug.checkShaderErrors = previousShaderChecks;
      if (budgetTimer !== null) clearTimeout(budgetTimer);
      offStore(); offHa();
      refresh.current = null;
      runtime.equipmentLights = null;
      layer.dispose();
      gl.shadowMap.enabled = previousShadows.enabled;
      gl.shadowMap.autoUpdate = previousShadows.autoUpdate;
      gl.shadowMap.type = previousShadows.type;
    };
  }, [runtime, scene, gl]);

  useFrame((_, delta) => {
    const index = runtime.index;
    let sceneChanged = false;
    if (
      index &&
      (preparedIndex.current.index !== index || preparedIndex.current.assetCount !== index.assets.size)
    ) {
      // The house store survives client-side navigation. Detect a new SceneIndex
      // even when a remount loads exactly the same asset IDs.
      sceneChanged = true;
    }
    if (lastOcclusionRevision.current !== runtime.occlusionRevision) {
      lastOcclusionRevision.current = runtime.occlusionRevision;
      sceneChanged = true;
    }
    if (sceneChanged) refresh.current?.();
    // R3F's first delta after an idle demand loop includes the whole idle gap. Cap that first step
    // so a light event after a quiet second cannot complete its 160 ms fade in one frame.
    if (runtime.equipmentLights?.tick(Math.min(delta, 1 / 30))) runtime.invalidate();
  });
}
