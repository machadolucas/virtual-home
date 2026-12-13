"use client";
/**
 * The DOM half of the marker layer.
 *
 * The 3D `InstancedMesh` dot (owned by `scene/markers.ts`) gives depth correctness — occluded by
 * walls, clipped by the cutaway, carried by the explode offset. But a 0.06 m sphere is a ~6 px
 * target, which fails both the hit-target and the accessibility requirements, so the **primary**
 * target is a DOM button: 24 px on a pointer device, 44 px on touch.
 *
 * State is never conveyed by hue alone: the dot's fill style (filled / hollow / dotted ring)
 * carries it too.
 */
import { memo, useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { useFrame } from "@react-three/fiber";
import { useStore } from "zustand";
import { clipGroupOf } from "@/house/model/explodeGroups";
import type { ManifestIndex } from "@/house/model/manifestIndex";
import type { ExplodeGroup, Placement } from "@/house/model/types";
import { OverlayNode, OverlayProjection } from "@/house/scene/overlayProjection";
import { classifyBattery, classifyState, haStore, placementEntityReference, readEntityState, readingConnection, type EntityState, type StateClass } from "@/house/store/haStore";
import { useHouseRuntime, useHouseStore } from "../hooks/useHouseStore";
import { useIsTouch, useNow } from "../hooks/useReducedMotion";

interface ProjectedMarker {
  position: Placement["position"];
  group: ExplodeGroup;
  node: OverlayNode<HTMLElement>;
}

/** Conservative margin for the touch target and its pop shadow at the canvas edge. */
const MARKER_EDGE_PADDING = 64;

/** Projects the mounted marker buttons into their shared, canvas-relative DOM host. */
export function MarkerDomLayer({ hostRef }: { hostRef: React.RefObject<HTMLDivElement | null> }) {
  const runtime = useHouseRuntime();
  const placements = useHouseStore((s) => s.placements);
  const equipmentVisible = useHouseStore((s) => s.layers.equipment);
  const treesVisible = useHouseStore((s) => s.layers.trees);
  const equipmentOcclusion = useHouseStore((s) => s.equipmentOcclusion);
  const occlusion = runtime.occlusion;
  useEffect(() => { runtime.invalidate(); }, [runtime, equipmentOcclusion]);
  const projector = useMemo(() => new OverlayProjection(), []);
  const point = useMemo(() => new THREE.Vector3(), []);
  const nodesRef = useRef(new Map<string, OverlayNode<HTMLElement>>());
  const markersRef = useRef<{
    nodes: Map<string, OverlayNode<HTMLElement>>;
    placements: readonly Placement[];
    manifest: ManifestIndex;
    markers: ProjectedMarker[];
  } | null>(null);
  const lastFrame = useRef<{
    markers: ProjectedMarker[];
    index: typeof runtime.index;
    clip: typeof runtime.clip;
    offsets: typeof runtime.offsets;
    revision: number;
    occlusionBatch: number;
  } | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const map = new Map<string, OverlayNode<HTMLElement>>();
    for (const el of host.querySelectorAll<HTMLElement>("[data-placement]")) {
      const id = el.dataset.placement;
      if (!id) continue;
      const previous = nodesRef.current.get(id);
      map.set(id, previous?.el === el ? previous : new OverlayNode(el));
    }
    nodesRef.current = map;
    runtime.invalidate();
  }, [hostRef, placements, equipmentVisible, treesVisible, runtime]);

  useEffect(() => () => {
    for (const node of nodesRef.current.values()) node.hide();
  }, []);

  useFrame(({ camera, size }) => {
    const { manifest, index, clip, offsets, occlusionRevision: revision } = runtime;
    const nodes = nodesRef.current;
    if (!manifest) {
      for (const node of nodes.values()) node.hide();
      lastFrame.current = null;
      return;
    }
    if (nodes.size === 0) return;
    let prepared = markersRef.current;
    if (prepared?.nodes !== nodes || prepared.placements !== placements || prepared.manifest !== manifest) {
      const markers: ProjectedMarker[] = [];
      for (const placement of placements) {
        const node = nodes.get(placement.id);
        if (!node) continue;
        const group = placement.surfaceId ? clipGroupOf(manifest, placement.surfaceId) : placement.floorId;
        markers.push({ position: placement.position, group, node });
      }
      prepared = { nodes, placements, manifest, markers };
      markersRef.current = prepared;
    }

    const occludes = equipmentOcclusion && !!index;
    if (equipmentOcclusion && index) occlusion.beginFrame(index, clip, camera, revision, runtime.invalidate);
    const occlusionBatch = occludes ? occlusion.batches : -1;
    const moved = projector.update(camera, size.width, size.height);
    const previous = lastFrame.current;
    if (!moved && previous?.markers === prepared.markers && previous.index === index &&
      previous.clip === clip && previous.offsets === offsets && previous.revision === revision &&
      previous.occlusionBatch === occlusionBatch) return;
    lastFrame.current = { markers: prepared.markers, index, clip, offsets, revision, occlusionBatch };

    for (const { position, group, node } of prepared.markers) {
      point.set(position[0], position[1] + (offsets.get(group) ?? 0), position[2]);
      if (!projector.groupVisible(index, group) || clip?.keeps(group, point) === false ||
        !projector.project(point, MARKER_EDGE_PADDING) || (occludes && occlusion.isOccluded(point))) {
        node.hide();
        continue;
      }
      node.place(projector.x, projector.y);
    }
  });

  return null;
}

export function MarkerButtons({ hostRef }: { hostRef: React.RefObject<HTMLDivElement | null> }) {
  const placements = useHouseStore((s) => s.placements);
  const equipmentVisible = useHouseStore((s) => s.layers.equipment);
  const treesVisible = useHouseStore((s) => s.layers.trees);
  const placing = useHouseStore((s) => s.tool === "place");
  const selection = useHouseStore((s) => s.selection);
  const touch = useIsTouch();
  const size = touch ? "h-11 w-11" : "h-6 w-6";

  return (
    <div ref={hostRef} className="pointer-events-none absolute inset-0 overflow-hidden">
      {placements.filter(p => p.symbol === "tree" ? treesVisible : equipmentVisible).map((placement) => (
        <MarkerButton
          key={placement.id}
          placement={placement}
          placing={placing}
          selected={selection?.kind === "equipment" && selection.id === placement.id}
          size={size}
        />
      ))}
    </div>
  );
}

const MarkerButton = memo(function MarkerButton({ placement, placing, selected, size }: {
  placement: Placement;
  placing: boolean;
  selected: boolean;
  size: string;
}) {
  const runtime = useHouseRuntime();
  // Only this button's dot and accessible name update when its reading changes.
  const entity = useStore(haStore, (s) =>
    readEntityState(s.entities, placementEntityReference(placement.entityId, placement.linkedEntities)),
  );
  const connection = useStore(haStore, readingConnection);
  const now = useNow();
  const cls: StateClass = classifyState(entity, connection, now);
  const battery = classifyBattery(entity?.battery);
  const shape =
    cls === "live"
      ? battery === "critical"
        ? "bg-overdue"
        : battery === "low"
          ? "bg-due"
          : "bg-ok"
      : cls === "stale"
        ? "border-2 border-dotted border-stale bg-transparent"
        : "border border-line-strong bg-transparent";
  return (
    <button
      type="button"
      data-placement={placement.id}
      style={{ pointerEvents: placing ? "none" : "auto" }}
      disabled={placing}
      hidden
      aria-pressed={selected}
      aria-label={markerLabel(placement.name, entity, cls)}
      onClick={() => runtime.select({ kind: "equipment", id: placement.id }, { frame: false })}
      onDoubleClick={() => void runtime.camera?.frameEquipment(placement.id)}
      className={`pointer-events-auto absolute left-0 top-0 -translate-x-1/2 -translate-y-1/2 ${size} rounded-full border-2 backdrop-blur-sm ${
        selected ? "border-accent bg-accent-soft" : "border-line-strong bg-surface/85"
      } shadow-pop`}
    >
      <span className={`mx-auto block h-2 w-2 rounded-full ${shape}`} aria-hidden="true" />
    </button>
  );
});

function markerLabel(name: string, entity: EntityState | undefined, cls: StateClass): string {
  const state =
    cls === "unlinked"
      ? "not linked to Home Assistant"
      : cls === "unavailable"
        ? "unavailable"
        : cls === "unknown"
          ? "state unknown"
          : cls === "disconnected"
            ? "Home Assistant disconnected"
            : `${entity?.state ?? "—"}${entity?.unit ? ` ${entity.unit}` : ""}`;
  const battery =
    entity?.battery === null || entity?.battery === undefined
      ? "battery unknown"
      : `battery ${entity.battery} percent`;
  return `${name} — ${state}, ${battery}`;
}
