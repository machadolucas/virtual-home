"use client";
/* eslint-disable react-hooks/immutability -- `HouseRuntime` is a deliberately mutable,
   non-reactive box handed around by context (see `src/house/runtime.ts`): the imperative layer
   publishes its handles onto it and React never re-renders because of it. The React Compiler
   rule assumes a hook's return value is immutable, which is precisely the assumption this
   design breaks on purpose — the alternative is putting `Object3D`s in React state. */
/**
 * The one place where store state becomes scene mutation.
 *
 * Each subscription is narrow, and each ends in exactly one imperative call plus (where something
 * visual actually changed) one `invalidate()`. Visibility and colours still resolve their complete
 * plans. The scene layers reuse geometry, instance slots and clipping planes across those changes.
 */
import { useEffect } from "react";
import * as THREE from "three";

import { presentedHouse } from "../xr/presentation";
import { shallow } from "zustand/vanilla/shallow";
import { planAllSurfaces } from "@/house/model/colorPlan";
import { buildGroupOrder, clipGroupOf, explodeOffset, groupsOf } from "@/house/model/explodeGroups";
import {
  cameraFacingRoomWalls,
  focusContextFor,
  focusCutSurfaceIds,
  focusCutYForSurface,
  preservesFocusCutSurface,
} from "@/house/model/focusContext";
import { roomAt } from "@/house/model/manifestIndex";
import { computeVisibility, isGroupVisible } from "@/house/model/visibilityPlan";
import type { Placement } from "@/house/model/types";
import { applyColors } from "@/house/scene/applyColors";
import { applyVisibility } from "@/house/scene/applyVisibility";
import { applyPlacementBodies, hasPlacementBody } from "@/house/scene/placementBodies";
import { applyExplode } from "@/house/scene/explode";
import { defaultSymbol, isPlacementSymbol } from "@/house/scene/symbols";
import { highlightTargets } from "@/house/scene/highlight";
import { inventoryOf, type SceneIndex } from "@/house/scene/SceneIndex";
import { WallSectionCaps } from "@/house/scene/wallSectionCaps";
import { classifyState, haStore, markerStateKey, placementEntityReference, readEntityState, readingConnection } from "@/house/store/haStore";
import type { HouseStore } from "@/house/store/createHouseStore";
import { useHouseRuntime } from "./useHouseStore";
import { isRouteVisible } from "@/house/model/routeVisibility";

/** The id the in-progress draft borrows while it has no row of its own. */
export const DRAFT_MARKER_ID = "__vh_draft__";

export function useSceneSync(): void {
  const runtime = useHouseRuntime();
  const store = runtime.store;

  // ---- visibility -------------------------------------------------------
  useEffect(() => {
    const wallCentresByFloor = new Map<string, Map<string, [number, number, number]>>();

    let sectionIndex: SceneIndex | null = null;
    let caps: WallSectionCaps | null = null;
    let allCutOffsets: typeof runtime.offsets | null = null;
    const worldCamera = new THREE.Vector3();
    const box = new THREE.Box3();
    const centre = new THREE.Vector3();

    const setFocusCuts = (cuts: ReadonlyMap<string, number>, refreshCaps: boolean) => {
      const { index, clip } = runtime;
      if (!index || !clip) return false;
      if (sectionIndex !== index) {
        refreshCaps = true;
        caps?.dispose();
        sectionIndex = index;
        caps = null;
      }
      if (!caps && cuts.size > 0) caps = new WallSectionCaps(index, clip);
      const wallsChanged = clip.setFocusCuts(cuts);
      const capsChanged = (refreshCaps || wallsChanged) && (caps?.update(cuts) ?? false);
      return capsChanged || wallsChanged;
    };

    const resolveFocus = (s: HouseStore) =>
      runtime.manifest
        ? focusContextFor(
            runtime.manifest,
            s.focusSelection,
            (id) => s.placements.find((p) => p.id === id),
            !s.editing && !s.routeDraft,
          )
        : null;

    const wallCentres = (floorId: string): Map<string, [number, number, number]> => {
      const index = runtime.index;
      const manifest = runtime.manifest;
      const cached = wallCentresByFloor.get(floorId);
      if (cached || !index || !manifest) return cached ?? new Map();
      const centres = new Map<string, [number, number, number]>();
      for (const [sid, surface] of manifest.surfaces) {
        if (surface.kind !== "wall" || manifest.floorOfSurface.get(sid) !== floorId) continue;
        const mesh = index.surfaceMesh.get(sid);
        if (!mesh) continue;
        box.setFromObject(mesh).getCenter(centre);
        centres.set(sid, [centre.x, centre.y, centre.z]);
      }
      wallCentresByFloor.set(floorId, centres);
      return centres;
    };

    const contextualRoomFocuses = (
      s: HouseStore,
      focus: ReturnType<typeof resolveFocus>,
    ): NonNullable<ReturnType<typeof resolveFocus>>[] => {
      if (focus?.roomId) return [focus];
      const manifest = runtime.manifest;
      if (!manifest) return [];
      const target = runtime.camera?.pose().target ?? [0, 0, 0];
      const floorIds = (focus?.floorId || s.activeFloorId
        ? [focus?.floorId ?? s.activeFloorId!]
        : [...manifest.floors.values()]
            .filter((floor) => !focus || floor.buildingId === focus.buildingId)
            .map((floor) => floor.id));

      const contexts: NonNullable<ReturnType<typeof resolveFocus>>[] = [];
      for (const floorId of floorIds) {
        const direct = roomAt(manifest, floorId, target[0], target[2]);
        if (direct) {
          const context = focusContextFor(manifest, { kind: "room", id: direct });
          if (context) contexts.push(context);
          continue;
        }

        // Camera targets often sit in a stair void or just outside an irregular footprint. Use the
        // closest label-safe room anchor on each visible floor. Global Show inside therefore opens
        // every building storey instead of silently choosing one arbitrary vertical datum.
        let closest: { id: string; distance: number } | null = null;
        for (const room of manifest.roomsByFloor.get(floorId) ?? []) {
          const point = manifest.roomAnchors.get(room.id)?.point;
          if (!point) continue;
          const distance = Math.hypot(point[0] - target[0], point[2] - target[2]);
          if (!closest || distance < closest.distance) closest = { id: room.id, distance };
        }
        const context = closest
          ? focusContextFor(manifest, { kind: "room", id: closest.id })
          : null;
        if (context) contexts.push(context);
      }
      return contexts;
    };

    const applyFocusCuts = (s: HouseStore, clearWhenInactive: boolean) => {
      const manifest = runtime.manifest;
      if (!manifest || !runtime.clip) return;
      const treesChanged = runtime.clip.setTreeContextCut(s.wallMode === "cut" || s.wallMode === "contextual");
      if (treesChanged) { runtime.occlusionRevision++; runtime.invalidate(); }
      if (s.wallMode === "cut") {
        // All cut is independent of the camera. Explode replaces the offset map, while a
        // visibility or asset update explicitly refreshes caps even at the same heights.
        if (!clearWhenInactive && sectionIndex === runtime.index && allCutOffsets === runtime.offsets) return;
        const cuts = new Map<string, number>();
        for (const floor of manifest.floors.values()) {
          const wallFaces = [...manifest.surfaces.values()]
            .filter(
              (surface) =>
                surface.kind === "wall" && manifest.floorOfSurface.get(surface.id) === floor.id,
            )
            .map((surface) => surface.id);
          const cap = floor.elevation + 0.9 + (runtime.offsets.get(floor.id) ?? 0);
          const floorY = floor.elevation + (runtime.offsets.get(floor.id) ?? 0);
          for (const sid of focusCutSurfaceIds(manifest, wallFaces)) {
            cuts.set(sid, focusCutYForSurface(manifest, sid, cap, floorY));
          }
        }
        const wallsChanged = setFocusCuts(cuts, clearWhenInactive);
        allCutOffsets = runtime.offsets;
        if (wallsChanged) { runtime.occlusionRevision++; runtime.invalidate(); }
        return;
      }
      allCutOffsets = null;
      const camera3d = runtime.camera3d;
      const focuses = s.wallMode === "contextual" && camera3d
        ? contextualRoomFocuses(s, resolveFocus(s))
        : [];
      if (focuses.length === 0 || !camera3d) {
        if (clearWhenInactive) {
          const wallsChanged = setFocusCuts(new Map(), true);
          if (wallsChanged) { runtime.occlusionRevision++; runtime.invalidate(); }
        }
        return;
      }
      const cuts = new Map<string, number>();
      const camera = camera3d.getWorldPosition(worldCamera);
      for (const focus of focuses) {
        if (!focus.roomId || !focus.floorId) continue;
        const room = manifest.rooms.get(focus.roomId);
        if (!room) continue;
        const groupOffset = runtime.offsets.get(focus.floorId) ?? 0;
        const cap =
          room.floorElevation +
          Math.min(0.9, (room.ceilingHeight ?? 2.5) * 0.4) +
          groupOffset;
        const facing = cameraFacingRoomWalls(
          manifest,
          focus.roomId,
          [camera.x, camera.y, camera.z],
          wallCentres(focus.floorId),
        );
        for (const sid of focusCutSurfaceIds(manifest, facing)) {
          if (!preservesFocusCutSurface(manifest, sid, focus.preserveSurfaceId)) {
            cuts.set(
              sid,
              focusCutYForSurface(manifest, sid, cap, room.floorElevation + groupOffset),
            );
          }
        }
      }
      const wallsChanged = setFocusCuts(cuts, clearWhenInactive);
      if (wallsChanged) { runtime.occlusionRevision++; runtime.invalidate(); }
    };

    const apply = (s: HouseStore) => {
      const index = runtime.index;
      if (!index || !runtime.manifest) return;
      const focus = resolveFocus(s);
      const plan = computeVisibility(runtime.manifest, {
        viewMode: s.viewMode,
        projection: s.projection,
        activeFloorId: s.activeFloorId,
        wallMode: s.wallMode,
        roofVisible: s.roofVisible,
        ceilingsVisible: s.ceilingsVisible,
        edgesVisible: s.edgesVisible,
        layers: s.layers,
        loadedAssetIds: [...index.assets.keys()],
        explode: s.explode,
        inventory: inventoryOf(index),
        focus,
      });
      index.hiddenGroups = new Set(groupsOf(runtime.manifest).filter((group) =>
        !isGroupVisible(runtime.manifest!, plan, group, { ...s, focus }),
      ));
      for (const [group, overlay] of index.overlay.floorGroups) overlay.visible = !index.hiddenGroups.has(group);
      runtime.occlusionRevision++;
      applyPlacementBodies(index, plan, s.placements, s.editing);
      applyVisibility(plan, index, runtime.invalidate);
      applyFocusCuts(s, true);
    };
    runtime.refreshFocusClipping = () => applyFocusCuts(presentedHouse(store.getState()), false);
    apply(presentedHouse(store.getState()));
    const unsubscribe = store.subscribe(
      (s: HouseStore) => ({ immersiveMode: s.immersiveMode,
        viewMode: s.viewMode,
        projection: s.projection,
        activeFloorId: s.activeFloorId,
        wallMode: s.wallMode,
        roofVisible: s.roofVisible,
        ceilingsVisible: s.ceilingsVisible,
        edgesVisible: s.edgesVisible,
        layers: s.layers,
        explode: s.explode,
        loaded: s.loadedAssetIds,
        focusSelection: s.focusSelection,
        placements: s.placements,
        editing: s.editing !== null,
        // A symbol and its guides track their own draft. Only a package body moves shell meshes.
        bodyDraft: s.editing?.placementId && runtime.index?.placementBodies.has(s.editing.placementId)
          ? s.editing : null,
        routeEditing: s.routeDraft !== null,
      }),
      () => {
        wallCentresByFloor.clear();
        apply(presentedHouse(store.getState()));
      },
      { equalityFn: shallow },
    );
    return () => {
      unsubscribe();
      caps?.dispose();
      runtime.refreshFocusClipping = null;
    };
  }, [runtime, store]);

  // ---- colours ----------------------------------------------------------
  useEffect(() => {
    const apply = (s: HouseStore) => {
      const index = runtime.index;
      if (!index || !runtime.manifest) return;
      applyColors(
        planAllSurfaces(runtime.manifest.manifest.surfaces, s.overrides),
        index,
        runtime.invalidate,
      );
    };
    apply(presentedHouse(store.getState()));
    // Overrides arrive from the server before the meshes exist: re-apply as assets land.
    return store.subscribe(
      (s) => ({ overrides: s.overrides, loaded: s.loadedAssetIds }),
      () => apply(presentedHouse(store.getState())),
      { equalityFn: shallow },
    );
  }, [runtime, store]);

  // ---- cutaway + explode (they compose through per-group planes) --------
  useEffect(() => {
    const apply = (s: HouseStore) => {
      const index = runtime.index;
      const clip = runtime.clip;
      if (!index || !clip || !runtime.manifest) return;
      const applied = applyExplode(index, s.explode, runtime.invalidate);
      runtime.offsets = applied.offsets;
      const order = buildGroupOrder(runtime.manifest);
      runtime.occlusionRevision++;
      clip.setCutAll(s.cut, (group) =>
        applied.offsets.get(group) ?? explodeOffset(order, group, s.explode.enabled ? s.explode.gap : 0),
      );
      runtime.refreshFocusClipping?.();
      runtime.invalidate();
    };
    apply(presentedHouse(store.getState()));
    return store.subscribe(
      (s: HouseStore) => ({ immersiveMode: s.immersiveMode, cut: s.cut, explode: s.explode, loaded: s.loadedAssetIds }),
      () => apply(presentedHouse(store.getState())),
      { equalityFn: shallow },
    );
  }, [runtime, store]);

  // ---- selection / hover highlight -------------------------------------
  useEffect(() => {
    const apply = (s: HouseStore) => {
      const index = runtime.index;
      const clip = runtime.clip;
      const highlighter = runtime.highlighter;
      if (!index || !clip || !highlighter) return;
      const selected = highlightTargets(index, s.selection);
      const hovered = highlightTargets(index, s.hover);
      highlighter.set(index, clip, selected.ids, hovered.primary, {
        intensity: selected.intensity,
        primary: selected.primary,
      });
      runtime.invalidate();
    };
    apply(presentedHouse(store.getState()));
    return store.subscribe(
      (s: HouseStore) => ({ immersiveMode: s.immersiveMode, selection: s.selection, hover: s.hover }),
      () => apply(presentedHouse(store.getState())),
      { equalityFn: shallow },
    );
  }, [runtime, store]);

  // ---- markers ----------------------------------------------------------
  useEffect(() => {
    const apply = (s: HouseStore) => {
      const index = runtime.index;
      const markers = runtime.markers;
      if (!index || !markers || !runtime.manifest) return;
      const ha = haStore.getState();
      const now = Date.now();
      const connection = readingConnection(ha);
      const groupOf = (p: Placement) =>
        p.surfaceId ? clipGroupOf(runtime.manifest!, p.surfaceId) : p.floorId;
      const stateOf = (p: Placement) =>
        markerStateKey(readEntityState(ha.entities, placementEntityReference(p.entityId, p.linkedEntities)), connection, now);
      const symbolOf = (p: Placement) =>
        isPlacementSymbol(p.symbol)
          ? p.symbol
          : defaultSymbol({
              category: p.category,
              mountKind: p.mount.kind,
              // No room means outdoors here: the package's rooms are interior only, so a
              // roomless placement is on the terrace, the balcony or in the yard.
              isOutdoor: p.roomId === null,
              entityId: p.entityId,
            });

      // The draft rides along as one more marker, so the thing being placed is **visible while
      // being placed**. Before this, a new placement was invisible until saved: the only feedback
      // was three numbers in the panel, which is a poor way to tell whether a lamp is where you
      // meant. The draft stays in client state.
      const draft = s.editing;
      const withDraft: Placement[] =
        draft === null
          ? s.placements
          : [
              // An existing placement being edited is replaced by its draft, so it does not draw
              // twice — once at the saved position and once under the cursor.
              ...s.placements.filter((p) => p.id !== draft.placementId),
              {
                id: draft.placementId ?? DRAFT_MARKER_ID,
                modelId: draft.modelId,
                equipmentId: draft.equipmentId,
                modelName: draft.modelName,
                name: draft.name,
                position: draft.physical,
                rotationYDeg: draft.rotationYDeg,
                lightAim: draft.lightAim ?? null,
                solarPanel: draft.solarPanel ?? null,
                ledLengthM: draft.ledLengthM ?? null,
                detectionRangeM: draft.detectionRangeM ?? null,
                treeHeightM: draft.treeHeightM ?? null,
                equipmentSize: draft.equipmentSize ?? null,
                mount: draft.mount,
                floorId: draft.floorId,
                roomId: draft.roomId,
                surfaceId: draft.surfaceId,
                locationNote: draft.locationNote,
                photoId: draft.photoId,
                entityId: draft.entityId ?? null,
                symbol: draft.symbol,
                category: draft.category ?? null,
              },
            ];

      // Hiding equipment also hides draft silhouettes for a clean model-only view.
      const drawn = withDraft.filter(p => (p.symbol === "tree" ? s.layers.trees : s.layers.equipment)
        && !hasPlacementBody(index, p.id, p.floorId));

      const overlayCount = index.overlay.floorGroups.size;
      const changed = markers.set(drawn, stateOf, groupOf, symbolOf);
      if (s.explode.enabled && overlayCount !== index.overlay.floorGroups.size) applyExplode(index, s.explode);
      if (changed) runtime.invalidate();
    };
    apply(presentedHouse(store.getState()));
    return store.subscribe(
      (s: HouseStore) => ({ immersiveMode: s.immersiveMode,
        placements: s.placements,
        editing: s.editing,
        equipmentLayer: s.layers.equipment,
        treesLayer: s.layers.trees,
        loaded: s.loadedAssetIds,
      }),
      () => apply(presentedHouse(store.getState())),
      { equalityFn: shallow },
    );
  }, [runtime, store]);

  // ---- routes -----------------------------------------------------------
  useEffect(() => {
    const apply = (s: HouseStore) => {
      const index = runtime.index;
      const routes = runtime.routes;
      if (!index || !routes) return;
      // One predicate for "is this run present on the viewed date" (planned, installed, removed),
      // shared with the inspector so the two can never disagree.
      // The "Infrastructure routes" checkbox defaulted to *off* while the lines were drawn
      // regardless — a control showing the opposite of the screen. It is honoured now.
      const visible = s.routes.filter((route) => isRouteVisible(route, s));
      const overlayCount = index.overlay.floorGroups.size;
      const changed = routes.set(visible, { tubes: !s.performanceMode, loadedAssets: s.loadedAssetIds });
      if (s.explode.enabled && overlayCount !== index.overlay.floorGroups.size) applyExplode(index, s.explode);
      if (changed) runtime.invalidate();
    };
    apply(presentedHouse(store.getState()));
    return store.subscribe(
      (s: HouseStore) => ({ immersiveMode: s.immersiveMode,
        routes: s.routes,
        loaded: s.loadedAssetIds,
        routeLayer: s.layers.routes,
        visibleSystems: s.visibleSystems,
        visibleRouteKinds: s.visibleRouteKinds,
        activeRoutesOnly: s.activeRoutesOnly,
        renovationDate: s.renovationDate,
        performanceMode: s.performanceMode,
        routeDraftId: s.routeDraft?.id ?? null,
      }),
      () => apply(presentedHouse(store.getState())),
      { equalityFn: shallow },
    );
  }, [runtime, store]);

  // ---- HA marker colours ------------------------------------------------
  useEffect(() => {
    /**
     * `invalidate()` is called **only** when an instance colour actually changed. A temperature
     * reading must not wake the GPU: the badge text is a DOM write handled by the label overlay.
     */
    const apply = () => {
      const markers = runtime.markers;
      if (!markers) return;
      const ha = haStore.getState();
      const now = Date.now();
      const connection = readingConnection(ha);
      let changed = false;
      for (const p of runtime.store.getState().placements) {
        if (!p.entityId) continue;
        const key = markerStateKey(readEntityState(ha.entities, placementEntityReference(p.entityId, p.linkedEntities)), connection, now);
        if (markers.setStateColor(p.id, key)) changed = true;
      }
      if (changed) runtime.invalidate();
    };
    const unsubEntities = haStore.subscribe((s) => s.entities, apply);
    const unsubConnection = haStore.subscribe(readingConnection, apply);
    // Staleness is time-based, so one 30 s interval reclassifies; it touches no store and
    // re-renders no React.
    const interval = setInterval(apply, 30_000);
    return () => {
      unsubEntities();
      unsubConnection();
      clearInterval(interval);
    };
  }, [runtime]);

  // ---- dev assertion: HA state never invents a value --------------------
  useEffect(() => {
    if (process.env.NODE_ENV === "production") return;
    return haStore.subscribe((s) => s.entities, (entities) => {
      for (const entity of Object.values(entities)) {
        if (classifyState(entity, "open", Date.now()) === "live" && entity.state === "") {
          console.warn(`[house] entity ${entity.entityId} reported an empty state`);
        }
      }
    });
  }, []);
}
