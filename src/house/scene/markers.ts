/**
 * Equipment markers: one `InstancedMesh` per explode group and symbol.
 *
 * 200 markers as 200 meshes would be 200 draw calls, 200 matrix updates and (with drei
 * `<Instances>`) 200 React components. Per group it is one draw call, ≤ 256 instances, an
 * `instanceColor` channel for the HA state, and the explode offset comes free from the overlay
 * group's transform.
 *
 * The **primary hit target is the DOM marker**, not this dot: a 0.06 m sphere is a ~6 px target,
 * which fails both the hit-target and the accessibility requirements. The 3D instance provides the
 * depth-correct, wall-occluded, cutaway-clipped dot and a secondary pick path.
 */
import * as THREE from "three";
import type { ExplodeGroup, Placement, PlacementId } from "@/house/model/types";
import type { ClipGroups } from "./clipGroups";
import { getViewerPalette, type MarkerStateClass } from "./palette";
import { overlayGroup, type SceneIndex } from "./SceneIndex";
import { isDirectionalSymbol, isLedBar } from "@/house/model/equipmentOptics";
import { equipmentSymbolScale } from "@/house/model/equipmentScale";
import { defaultLightAim, isSpotlightSymbol } from "@/house/model/equipmentLight";
import { DEFAULT_SOLAR_PANEL_CONFIG } from "@/house/model/solarPanel";
import { symbolGeometry, type PlacementSymbol } from "./symbols";

export const MARKER_CAPACITY = 256;
export const MARKER_RADIUS = 0.06;

/**
 * Instance colour for one HA state class, from the live tokens (`scene/palette.ts`).
 *
 * Style, not the only channel — the DOM marker carries the state as a shape too (filled / hollow /
 * dotted ring), so a viewer who cannot separate the hues loses nothing.
 */
export function markerColor(stateClass: string): number {
  const palette = getViewerPalette();
  return palette.marker[stateClass as MarkerStateClass] ?? palette.marker.unlinked;
}

export interface MarkerGroupState {
  mesh: THREE.InstancedMesh;
  ids: PlacementId[];
}

interface MarkerGroup extends MarkerGroupState {
  symbol: PlacementSymbol;
  placements: Placement[];
  stateClasses: string[];
  colors: number[];
  matrixChanged: boolean;
  colorChanged: boolean;
}

/**
 * One instanced mesh per (explode group × symbol).
 *
 * The split by symbol is what lets a lamp post look like a lamp post: instancing needs one
 * geometry per mesh, so a second silhouette means a second mesh. The cost is bounded — a
 * household uses a handful of symbols per floor, and each mesh is still one draw call for up to
 * 256 markers, which is the property they were instanced for in the first place.
 */
type MarkerKey = string;

const keyOf = (group: ExplodeGroup, symbol: PlacementSymbol): MarkerKey => `${group}::${symbol}`;

/** A hidden mesh can accumulate edits between renders. Keep at most one pending upload range. */
function markInstanceRange(attribute: THREE.InstancedBufferAttribute, index: number): void {
  const count = attribute.itemSize;
  const start = index * count;
  const range = attribute.updateRanges[0];
  if (!range) {
    attribute.addUpdateRange(start, count);
    return;
  }
  const end = Math.max(start + count, range.start + range.count);
  range.start = Math.min(start, range.start);
  range.count = end - range.start;
}

export class MarkerLayer {
  private readonly materials = new Map<ExplodeGroup, THREE.MeshStandardMaterial>();
  private readonly groups = new Map<MarkerKey, MarkerGroup>();
  private readonly groupsByMesh = new WeakMap<THREE.Object3D, MarkerGroup>();
  private readonly locations = new Map<PlacementId, { group: MarkerGroup; index: number }>();
  private readonly matrix = new THREE.Matrix4();
  private readonly quaternion = new THREE.Quaternion();
  private readonly euler = new THREE.Euler();
  private readonly position = new THREE.Vector3();
  private readonly unitScale = new THREE.Vector3(1, 1, 1);
  private readonly color = new THREE.Color();

  constructor(
    private readonly index: SceneIndex,
    private readonly clip: ClipGroups,
  ) {}

  private groupFor(group: ExplodeGroup, symbol: PlacementSymbol): MarkerGroup {
    const key = keyOf(group, symbol);
    let state = this.groups.get(key);
    if (!state) {
      // Clipping planes are shared within a floor only. Attaching the next
      // floor to the same material would replace the previous floor's planes.
      let base = this.materials.get(group);
      if (!base) {
        base = new THREE.MeshStandardMaterial({ roughness: 0.94, metalness: 0 });
        this.materials.set(group, base);
      }
      const material = symbol === "tree" ? base.clone() : base;
      if (symbol === "tree") material.vertexColors = true;
      const mesh = new THREE.InstancedMesh(
        symbolGeometry(symbol),
        material,
        MARKER_CAPACITY,
      );
      // These are compact fixture symbols, not hollow light housings. Their solid silhouette
      // must not extinguish the emitter inside it; physical walls/appliances still occlude light.
      mesh.castShadow = !(isLedBar(symbol) || isSpotlightSymbol(symbol) || ["lamp_post", "floor_lamp", "wall_lamp", "ceiling_lamp"].includes(symbol));
      mesh.receiveShadow = true;
      mesh.name = `vh-markers-${group}-${symbol}`;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(
        new Float32Array(MARKER_CAPACITY * 3),
        3,
      ).setUsage(THREE.DynamicDrawUsage);
      // Initial bufferData uploads the whole array; discard pending ranges on that upload too.
      for (const attr of [mesh.instanceMatrix, mesh.instanceColor]) {
        attr.onUpload(() => attr.clearUpdateRanges());
      }
      mesh.count = 0;
      // Refit on instance changes below. The same bounds also keep distant
      // symbols out of each of the six point-light shadow views.
      if (symbol === "tree") this.clip.attachTree(mesh, group);
      else this.clip.attach(mesh, group);
      overlayGroup(this.index, group).add(mesh);
      state = { mesh, ids: [], symbol, placements: [], stateClasses: [], colors: [],
        matrixChanged: false, colorChanged: false };
      this.groups.set(key, state);
      this.groupsByMesh.set(mesh, state);
    }
    return state;
  }

  /** Reconcile immutable placement records in their existing slots. Positions stay physical. */
  set(
    placements: readonly Placement[],
    stateOf: (p: Placement) => string,
    groupOf: (p: Placement) => ExplodeGroup,
    symbolOf: (p: Placement) => PlacementSymbol = () => "generic",
  ): boolean {
    let locationsChanged = false;
    for (const state of this.groups.values()) {
      state.mesh.count = 0;
      state.matrixChanged = false;
      state.colorChanged = false;
    }
    for (const p of placements) {
      const symbol = symbolOf(p);
      const state = this.groupFor(groupOf(p), symbol);
      if (state.mesh.count >= MARKER_CAPACITY) continue;
      const i = state.mesh.count;
      if (state.placements[i] !== p) this.setTransform(state, i, p);
      state.placements[i] = p;
      if (state.ids[i] !== p.id) {
        state.ids[i] = p.id;
        locationsChanged = true;
      }
      state.stateClasses[i] = symbol === "tree" ? "unlinked" : stateOf(p);
      if (this.writeColor(state, i)) state.colorChanged = true;
      state.mesh.count = i + 1;
    }
    let changed = false;
    for (const state of this.groups.values()) {
      const count = state.mesh.count;
      state.mesh.visible = count > 0;
      if (state.matrixChanged) state.mesh.instanceMatrix.needsUpdate = true;
      if (state.ids.length !== count) locationsChanged = true;
      if (state.matrixChanged || state.ids.length !== count) {
        // Picking and stacking use instance bounds; discard them when geometry or count changes.
        state.mesh.boundingSphere = null;
        state.mesh.boundingBox = null;
        changed = true;
      }
      if (state.colorChanged && state.mesh.instanceColor) {
        state.mesh.instanceColor.needsUpdate = true;
        changed = true;
      }
      state.placements.length = state.ids.length = state.stateClasses.length = state.colors.length = count;
    }
    if (locationsChanged) {
      this.locations.clear();
      for (const state of this.groups.values()) {
        for (const [index, id] of state.ids.entries()) {
          if (!this.locations.has(id)) this.locations.set(id, { group: state, index });
        }
      }
    }
    return changed || locationsChanged;
  }

  private setTransform(state: MarkerGroup, i: number, p: Placement): void {
    const { symbol, mesh } = state;
    this.position.fromArray(p.position);
    const panel = symbol === "solar_panel" ? p.solarPanel ?? DEFAULT_SOLAR_PANEL_CONFIG : null;
    this.euler.set(THREE.MathUtils.degToRad(panel?.tiltDeg ?? 0), THREE.MathUtils.degToRad(p.rotationYDeg ?? 0), 0, "YXZ");
    this.unitScale.fromArray(equipmentSymbolScale(p));
    if (isDirectionalSymbol(symbol)) {
      const aim = p.lightAim ?? defaultLightAim(symbol, p.rotationYDeg);
      this.euler.set(THREE.MathUtils.degToRad(-aim.pitchDeg), THREE.MathUtils.degToRad(aim.yawDeg), 0, "YXZ");
    }
    this.quaternion.setFromEuler(this.euler);
    this.matrix.compose(this.position, this.quaternion, this.unitScale);
    if (state.placements[i] && this.matrix.elements.every((value, component) =>
      Math.fround(value) === mesh.instanceMatrix.array[i * 16 + component])) return;
    mesh.setMatrixAt(i, this.matrix);
    markInstanceRange(mesh.instanceMatrix, i);
    state.matrixChanged = true;
  }

  private writeColor(state: MarkerGroup, i: number): boolean {
    const hex = state.symbol === "tree" ? 0xffffff : markerColor(state.stateClasses[i]!);
    if (state.colors[i] === hex) return false;
    state.colors[i] = hex;
    state.mesh.setColorAt(i, this.color.setHex(hex));
    markInstanceRange(state.mesh.instanceColor!, i);
    return true;
  }

  /** Recolour one marker in place. Returns true when a colour actually changed (→ invalidate). */
  setStateColor(placementId: PlacementId, stateClass: string): boolean {
    const location = this.locations.get(placementId);
    if (!location || location.group.symbol === "tree") return false;
    const { group, index } = location;
    group.stateClasses[index] = stateClass;
    if (!this.writeColor(group, index)) return false;
    group.mesh.instanceColor!.needsUpdate = true;
    return true;
  }

  refreshPalette(): void {
    for (const state of this.groups.values()) {
      let changed = false;
      for (let i = 0; i < state.ids.length; i++) if (this.writeColor(state, i)) changed = true;
      if (changed) state.mesh.instanceColor!.needsUpdate = true;
    }
  }

  /** `hit.instanceId` → placement id. */
  placementAt(mesh: THREE.Object3D, instanceId: number): PlacementId | null {
    return this.groupsByMesh.get(mesh)?.ids[instanceId] ?? null;
  }

  get meshes(): THREE.InstancedMesh[] {
    return [...this.groups.values()].map((s) => s.mesh);
  }

  dispose(): void {
    for (const state of this.groups.values()) {
      this.groupsByMesh.delete(state.mesh);
      state.mesh.removeFromParent();
      state.mesh.dispose();
      state.mesh.customDepthMaterial?.dispose();
      state.mesh.customDistanceMaterial?.dispose();
      if (state.symbol === "tree") {
        const materials = Array.isArray(state.mesh.material) ? state.mesh.material : [state.mesh.material];
        for (const material of materials) material.dispose();
      }
    }
    this.groups.clear();
    this.locations.clear();
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
    // The symbol geometries are shared and immutable, so they outlive one layer on purpose:
    // disposing them here would pull the geometry out from under a second workspace mounting.
  }
}
