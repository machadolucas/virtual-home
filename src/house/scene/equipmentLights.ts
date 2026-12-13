import * as THREE from "three";
import type { Vec3 } from "../model/types";
import { LEGACY_POINT_INTENSITY, LEGACY_SPOT_INTENSITY, type FixtureLightOptics } from "../model/lightProfiles";
import type { AssetEntry, SceneIndex } from "./SceneIndex";
import { LightEmitters } from "./lightEmitters";

/** Fixed light slots keep shader programs stable when HA lights switch on and off. */
export const LIGHT_SLOTS_PER_KIND = 6;
/** Twelve detailed sources plus daylight leave texture units for the model materials. */
export const LIGHT_BUDGET = { point: 6, spot: 6 } as const;
export const PERFORMANCE_LIGHT_BUDGET = { point: 1, spot: 1 } as const;
/** Short enough to feel live, long enough to avoid a hard flash on an HA event. */
export const LIGHT_FADE_SECONDS = 0.16;

const SETTLE_EPSILON = 0.0005;

export interface EquipmentLightSpec {
  id: string;
  spot: boolean;
  position: Vec3;
  direction: Vec3;
  color: Vec3;
  brightness: number;
  roomId?: string;
  optics?: FixtureLightOptics;
  highResolutionShadow?: boolean;
}

export interface EquipmentLightBudget {
  point: number;
  spot: number;
}

export interface RenderedEquipmentLight {
  id: string;
  kind: "point" | "spot" | "projection";
  intensity: number;
  castShadow: boolean;
  shadowMapSize: number;
  shadowMapAllocated: boolean;
  fading: boolean;
}

/** One cheap, source-specific illumination patch for an active light outside the shadow pool. */
export interface EquipmentLightProjectionSpec {
  /** Unique patch id; one source can illuminate several receiving faces. */
  id: string;
  sourceId: string;
  surfaceId: string | null;
  geometry: THREE.BufferGeometry;
  matrixWorld: THREE.Matrix4;
  hitPoint: Vec3;
  radius: number;
  /** Extend the patch along the emitting bar's axis projected onto the receiving surface. */
  axis?: Vec3;
  halfLength?: number;
  color: Vec3;
  brightness: number;
  clippingPlanes: readonly THREE.Plane[];
  clipIntersection: boolean;
}

export interface RenderedEquipmentLightProjection {
  id: string;
  sourceId: string;
  surfaceId: string | null;
  opacity: number;
  radius: number;
  fading: boolean;
  clippingPlaneCount: number;
  clipIntersection: boolean;
}

interface Fade {
  elapsed: number;
  fromIntensity: number;
  toIntensity: number;
  fromColor: THREE.Color;
  toColor: THREE.Color;
}

interface ProjectionFade {
  elapsed: number;
  fromOpacity: number;
  toOpacity: number;
  fromColor: THREE.Color;
  toColor: THREE.Color;
}

interface ProjectionEntry {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  material: THREE.ShaderMaterial;
  radius: number;
  sourceId: string;
  surfaceId: string | null;
}

/**
 * Keep ordinary model surfaces matte while retaining authored highlights on metallic trim.
 * Both receive light and act as full-geometry occluders. `clipShadows=false` is
 * deliberate: cutaway/focus clipping changes what the camera sees, while the original wall and
 * door geometry continues to block a neighbouring room's light.
 */
export function prepareEquipmentLightSurfaces(index: SceneIndex, assets: Iterable<AssetEntry> = index.assets.values()): boolean {
  let changed = false;
  for (const entry of assets) {
    if (index.manifest.assets.get(entry.id)?.kind === "scan-reference") continue;
    for (const mesh of entry.meshes) {
      if (!mesh.castShadow || !mesh.receiveShadow) {
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        changed = true;
      }
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const material of materials) {
        const standard = material as THREE.MeshStandardMaterial;
        if ("roughness" in standard && standard.metalness === 0 && standard.roughness < 0.94) {
          standard.roughness = 0.94;
          changed = true;
        }
        if (material.clipShadows) {
          material.clipShadows = false;
          changed = true;
        }
      }
    }
  }
  return changed;
}

/** Local illustrative illumination with a fixed pool and a bounded shadow budget. */
export class EquipmentLightLayer {
  readonly root = new THREE.Group();
  private readonly emitters = new LightEmitters(this.root);
  private readonly points: THREE.PointLight[] = [];
  private readonly spots: THREE.SpotLight[] = [];
  private readonly fades = new Map<THREE.Light, Fade>();
  private readonly projections = new Map<string, ProjectionEntry>();
  private readonly projectionFades = new Map<string, ProjectionFade>();
  private readonly assignments = new Map<THREE.Light, string>();
  private signature = "";
  private active: EquipmentLightSpec[] = [];

  constructor(scene: THREE.Scene) {
    this.root.name = "vh-equipment-lights";
    this.resizePool(this.points, LIGHT_SLOTS_PER_KIND, false);
    this.resizePool(this.spots, LIGHT_SLOTS_PER_KIND, true);
    scene.add(this.root);
  }

  private resizePool(lights: Array<THREE.PointLight | THREE.SpotLight>, size: number, spot: boolean): void {
    while (lights.length > size) {
      const light = lights.pop()!;
      this.fades.delete(light);
      this.assignments.delete(light);
      light.removeFromParent();
      if (light instanceof THREE.SpotLight) light.target.removeFromParent();
      light.dispose();
    }
    while (lights.length < size) {
      const light = spot ? new THREE.SpotLight(0xffffff, 0, 8, Math.PI / 7, 0.45, 2) : new THREE.PointLight(0xffffff, 0, 5, 2);
      light.name = `vh-live-${spot ? "spot" : "point"}-${lights.length}`;
      configureShadow(light, spot ? 256 : 128);
      lights.push(light);
      this.root.add(light);
      if (light instanceof THREE.SpotLight) this.root.add(light.target);
    }
  }

  /** Caller orders candidates by selection and stable identity. Returns true only for a target change. */
  set(
    specs: readonly EquipmentLightSpec[],
    budget: EquipmentLightBudget = LIGHT_BUDGET,
    projections: readonly EquipmentLightProjectionSpec[] = [],
    softShadows = true,
  ): boolean {
    const points = specs.filter((spec) => !spec.spot).slice(0, budget.point);
    const spots = specs.filter((spec) => spec.spot).slice(0, budget.spot);
    const projectionSignature = projections.map((projection) => [
      projection.id,
      projection.sourceId,
      projection.surfaceId,
      projection.geometry.uuid,
      projection.matrixWorld.elements,
      projection.hitPoint,
      projection.radius,
      projection.axis,
      projection.halfLength,
      projection.color,
      projection.brightness,
      projection.clippingPlanes.map((plane) => [
        plane.normal.x,
        plane.normal.y,
        plane.normal.z,
        plane.constant,
      ]),
      projection.clipIntersection,
    ]);
    const signature = JSON.stringify([specs, budget.point, budget.spot, projectionSignature, softShadows]);
    if (signature === this.signature) return false;
    this.signature = signature;
    // Changing the user budget may compile a new shader; ordinary HA changes keep these pools.
    this.resizePool(this.points, budget.point, false);
    this.resizePool(this.spots, budget.spot, true);
    this.active = [...specs];
    this.emitters.set(specs);
    this.reconcile(this.points, points, budget.point);
    this.reconcile(this.spots, spots, budget.spot);
    for (const light of [...this.points, ...this.spots]) light.shadow.radius = softShadows ? 2 : 0;
    this.reconcileProjections(projections);
    return true;
  }

  private reconcileProjections(specs: readonly EquipmentLightProjectionSpec[]): void {
    const wanted = new Map(specs.map((spec) => [spec.id, spec]));
    for (const [id, entry] of this.projections) {
      const spec = wanted.get(id);
      if (spec) {
        wanted.delete(id);
        this.applyProjection(entry, spec);
      } else {
        this.startProjectionFade(id, entry, 0, projectionColor(entry.material));
      }
    }
    for (const [id, spec] of wanted) {
      const material = projectionMaterial(spec);
      const mesh = new THREE.Mesh(spec.geometry, material);
      mesh.name = `vh-light-projection-${id}`;
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(spec.matrixWorld);
      mesh.renderOrder = 2;
      const entry = {
        mesh,
        material,
        radius: spec.radius,
        sourceId: spec.sourceId,
        surfaceId: spec.surfaceId,
      };
      this.projections.set(id, entry);
      this.root.add(mesh);
      this.startProjectionFade(id, entry, projectionOpacity(spec), projectionTargetColor(spec));
    }
  }

  private applyProjection(entry: ProjectionEntry, spec: EquipmentLightProjectionSpec): void {
    entry.mesh.geometry = spec.geometry;
    entry.mesh.matrix.copy(spec.matrixWorld);
    entry.mesh.matrixWorldNeedsUpdate = true;
    const clippingChanged =
      entry.material.clippingPlanes?.length !== spec.clippingPlanes.length ||
      entry.material.clipIntersection !== spec.clipIntersection;
    entry.material.clippingPlanes = [...spec.clippingPlanes];
    entry.material.clipping = spec.clippingPlanes.length > 0;
    entry.material.clipIntersection = spec.clipIntersection;
    if (clippingChanged) entry.material.needsUpdate = true;
    entry.material.uniforms.center!.value.fromArray(spec.hitPoint);
    entry.material.uniforms.radius!.value = spec.radius;
    entry.material.uniforms.axis!.value.set(...(spec.axis ?? [0, 0, 0]));
    entry.material.uniforms.halfLength!.value = spec.halfLength ?? 0;
    entry.radius = spec.radius;
    entry.sourceId = spec.sourceId;
    entry.surfaceId = spec.surfaceId;
    this.startProjectionFade(spec.id, entry, projectionOpacity(spec), projectionTargetColor(spec));
  }

  private reconcile(
    lights: readonly (THREE.PointLight | THREE.SpotLight)[],
    specs: readonly EquipmentLightSpec[],
    budget: number,
  ): void {
    const wanted = new Map(specs.map((spec) => [spec.id, spec]));
    const reserved = new Set<number>();

    // Keep surviving fixtures in their current slots. Otherwise A switching off would shift B
    // into A's slot and abruptly discard A's fade-out.
    for (let i = 0; i < budget; i++) {
      const light = lights[i]!;
      const id = this.assignments.get(light);
      const spec = id ? wanted.get(id) : undefined;
      if (!spec) continue;
      reserved.add(i);
      wanted.delete(id!);
      this.apply(light, spec);
    }

    for (let i = 0; i < lights.length; i++) {
      const light = lights[i]!;
      if (!light.castShadow && i < budget) light.shadow.needsUpdate = true;
      light.castShadow = i < budget;
      if (i >= budget) this.apply(light, undefined);
      else if (!reserved.has(i) && this.assignments.has(light)) this.apply(light, undefined);
    }

    for (const spec of wanted.values()) {
      let slot = lights.findIndex(
        (light, i) =>
          i < budget &&
          !reserved.has(i) &&
          (!this.assignments.has(light) || (light.intensity === 0 && !this.fades.has(light))),
      );
      // At a full budget a newly prioritized fixture must replace one old occupant. Selection-driven
      // priority replacement is allowed to be immediate; HA changes with spare capacity still fade.
      if (slot < 0) {
        for (let i = budget - 1; i >= 0; i--) {
          if (!reserved.has(i)) { slot = i; break; }
        }
      }
      if (slot < 0) continue;
      reserved.add(slot);
      this.apply(lights[slot]!, spec);
    }
  }

  /** Advance active fades. Returning true asks demand rendering for one more frame. */
  tick(deltaSeconds: number): boolean {
    if (!(deltaSeconds > 0)) return false;
    let changed = this.emitters.tick(deltaSeconds);
    for (const [light, fade] of this.fades) {
      fade.elapsed = Math.min(LIGHT_FADE_SECONDS, fade.elapsed + deltaSeconds);
      const t = fade.elapsed / LIGHT_FADE_SECONDS;
      const eased = t * t * (3 - 2 * t);
      light.intensity = THREE.MathUtils.lerp(fade.fromIntensity, fade.toIntensity, eased);
      light.color.copy(fade.fromColor).lerp(fade.toColor, eased);
      changed = true;
      if (
        fade.elapsed >= LIGHT_FADE_SECONDS ||
        (Math.abs(light.intensity - fade.toIntensity) < SETTLE_EPSILON &&
          colorDistance(light.color, fade.toColor) < SETTLE_EPSILON)
      ) {
        light.intensity = fade.toIntensity;
        light.color.copy(fade.toColor);
        this.fades.delete(light);
      }
    }
    for (const [id, fade] of this.projectionFades) {
      const entry = this.projections.get(id);
      if (!entry) {
        this.projectionFades.delete(id);
        continue;
      }
      fade.elapsed = Math.min(LIGHT_FADE_SECONDS, fade.elapsed + deltaSeconds);
      const t = fade.elapsed / LIGHT_FADE_SECONDS;
      const eased = t * t * (3 - 2 * t);
      entry.material.uniforms.opacity!.value = THREE.MathUtils.lerp(
        fade.fromOpacity,
        fade.toOpacity,
        eased,
      );
      (entry.material.uniforms.glowColor!.value as THREE.Color)
        .copy(fade.fromColor)
        .lerp(fade.toColor, eased);
      changed = true;
      if (fade.elapsed >= LIGHT_FADE_SECONDS) {
        entry.material.uniforms.opacity!.value = fade.toOpacity;
        (entry.material.uniforms.glowColor!.value as THREE.Color).copy(fade.toColor);
        this.projectionFades.delete(id);
        if (fade.toOpacity === 0) {
          entry.mesh.removeFromParent();
          entry.material.dispose();
          this.projections.delete(id);
        }
      }
    }
    return changed;
  }

  get fading(): boolean {
    return this.fades.size > 0 || this.projectionFades.size > 0;
  }

  private startProjectionFade(
    id: string,
    entry: ProjectionEntry,
    targetOpacity: number,
    targetColor: THREE.Color,
  ): void {
    const opacity = entry.material.uniforms.opacity!.value as number;
    const color = projectionColor(entry.material);
    const pending = this.projectionFades.get(id);
    if (pending?.toOpacity === targetOpacity && pending.toColor.equals(targetColor)) return;
    if (
      Math.abs(opacity - targetOpacity) < SETTLE_EPSILON &&
      colorDistance(color, targetColor) < SETTLE_EPSILON
    ) {
      this.projectionFades.delete(id);
      return;
    }
    this.projectionFades.set(id, {
      elapsed: 0,
      fromOpacity: opacity,
      toOpacity: targetOpacity,
      fromColor: color.clone(),
      toColor: targetColor,
    });
  }

  private apply(
    light: THREE.PointLight | THREE.SpotLight,
    spec: EquipmentLightSpec | undefined,
  ): void {
    const targetColor = spec
      ? new THREE.Color().setRGB(...spec.color, THREE.SRGBColorSpace)
      : light.color.clone();
    const targetIntensity = spec
      ? spec.brightness * (spec.optics?.intensity ?? (spec.spot ? LEGACY_SPOT_INTENSITY : LEGACY_POINT_INTENSITY))
      : 0;
    if (!spec) {
      resizeShadow(light, light instanceof THREE.SpotLight ? 256 : 128);
      this.startFade(light, targetIntensity, targetColor);
      return;
    }

    if (this.assignments.get(light) !== spec.id) {
      // Priority changes can reuse a fixed slot at a different physical position. Never carry the
      // previous fixture's brightness across the room; the new occupant fades up from dark.
      light.intensity = 0;
      light.color.copy(targetColor);
      this.fades.delete(light);
      this.assignments.set(light, spec.id);
    }
    const moved = light.position.x !== spec.position[0] || light.position.y !== spec.position[1] || light.position.z !== spec.position[2];
    const aimed = light instanceof THREE.SpotLight && (
      light.target.position.x !== spec.position[0] + spec.direction[0] ||
      light.target.position.y !== spec.position[1] + spec.direction[1] ||
      light.target.position.z !== spec.position[2] + spec.direction[2]
    );
    const distance = spec.optics?.rangeM ?? (spec.spot ? 8 : 5);
    const angle = spec.optics?.angle ?? Math.PI / 7;
    const coneChanged = light instanceof THREE.SpotLight && light.angle !== angle;
    if (moved || aimed || light.distance !== distance || coneChanged || !light.shadow.map) light.shadow.needsUpdate = true;
    light.distance = distance;
    const baseShadowSize = spec.spot ? 256 : 128;
    resizeShadow(light, spec.highResolutionShadow ? baseShadowSize * 2 : baseShadowSize);
    light.userData.vhRoom = spec.roomId ?? "";
    light.position.fromArray(spec.position);
    if (light instanceof THREE.SpotLight) {
      light.angle = angle;
      light.penumbra = spec.optics?.penumbra ?? 0.45;
      light.target.position.set(
        spec.position[0] + spec.direction[0],
        spec.position[1] + spec.direction[1],
        spec.position[2] + spec.direction[2],
      );
      light.target.updateMatrixWorld();
    }
    light.updateMatrixWorld();
    this.startFade(light, targetIntensity, targetColor);
  }

  private startFade(light: THREE.Light, targetIntensity: number, targetColor: THREE.Color): void {
    const pending = this.fades.get(light);
    if (pending?.toIntensity === targetIntensity && pending.toColor.equals(targetColor)) return;
    if (
      Math.abs(light.intensity - targetIntensity) < SETTLE_EPSILON &&
      colorDistance(light.color, targetColor) < SETTLE_EPSILON
    ) {
      light.intensity = targetIntensity;
      light.color.copy(targetColor);
      this.fades.delete(light);
      return;
    }
    this.fades.set(light, {
      elapsed: 0,
      fromIntensity: light.intensity,
      toIntensity: targetIntensity,
      fromColor: light.color.clone(),
      toColor: targetColor,
    });
  }

  /** Geometry changes invalidate depth; brightness/colour and camera movement do not. */
  invalidateShadows(): void {
    for (const light of [...this.points, ...this.spots]) light.shadow.needsUpdate = true;
  }

  get detailedLights(): readonly (THREE.PointLight | THREE.SpotLight)[] { return [...this.points, ...this.spots]; }

  get shadowsDirty(): boolean {
    return [...this.points, ...this.spots].some((light) => light.castShadow && light.shadow.needsUpdate &&
      (light.intensity > 0 || (this.fades.get(light)?.toIntensity ?? 0) > 0));
  }

  snapshot(): EquipmentLightSpec[] {
    return this.active.map((spec) => ({ ...spec }));
  }

  /** Read-only diagnostics for the browser regression hook. */
  renderedSnapshot(): RenderedEquipmentLight[] {
    const result: RenderedEquipmentLight[] = [];
    const append = (light: THREE.PointLight | THREE.SpotLight, kind: "point" | "spot") => {
      const id = this.assignments.get(light);
      if (!id || (light.intensity === 0 && !this.fades.has(light))) return;
      result.push({
        id,
        kind,
        intensity: light.intensity,
        castShadow: light.castShadow,
        shadowMapSize: light.shadow.mapSize.width,
        shadowMapAllocated: light.shadow.map !== null,
        fading: this.fades.has(light),
      });
    };
    for (const light of this.points) append(light, "point");
    for (const light of this.spots) append(light, "spot");
    const projectedSources = new Map<string, { intensity: number; fading: boolean }>();
    for (const [id, entry] of this.projections) {
      const opacity = entry.material.uniforms.opacity!.value as number;
      if (opacity === 0 && !this.projectionFades.has(id)) continue;
      const current = projectedSources.get(entry.sourceId);
      projectedSources.set(entry.sourceId, {
        intensity: Math.max(current?.intensity ?? 0, opacity),
        fading: (current?.fading ?? false) || this.projectionFades.has(id),
      });
    }
    for (const [sourceId, projection] of projectedSources) {
      result.push({
        id: sourceId,
        kind: "projection",
        intensity: projection.intensity,
        castShadow: false,
        shadowMapSize: 0,
        shadowMapAllocated: false,
        fading: projection.fading,
      });
    }
    return result;
  }

  projectedSnapshot(): RenderedEquipmentLightProjection[] {
    return [...this.projections].map(([id, entry]) => ({
      id,
      sourceId: entry.sourceId,
      surfaceId: entry.surfaceId,
      opacity: entry.material.uniforms.opacity!.value as number,
      radius: entry.radius,
      fading: this.projectionFades.has(id),
      clippingPlaneCount: entry.material.clippingPlanes?.length ?? 0,
      clipIntersection: entry.material.clipIntersection,
    }));
  }

  dispose(): void {
    this.emitters.dispose();
    this.root.removeFromParent();
    for (const light of [...this.points, ...this.spots]) light.dispose();
    this.root.clear();
    this.fades.clear();
    for (const entry of this.projections.values()) entry.material.dispose();
    this.projections.clear();
    this.projectionFades.clear();
    this.assignments.clear();
    this.active = [];
  }
}

function projectionOpacity(spec: EquipmentLightProjectionSpec): number {
  return Math.min(0.75, Math.max(0, spec.brightness) * 0.5);
}

function projectionTargetColor(spec: EquipmentLightProjectionSpec): THREE.Color {
  return new THREE.Color().setRGB(...spec.color, THREE.SRGBColorSpace);
}

function projectionColor(material: THREE.ShaderMaterial): THREE.Color {
  return material.uniforms.glowColor!.value as THREE.Color;
}

function projectionMaterial(spec: EquipmentLightProjectionSpec): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      center: { value: new THREE.Vector3(...spec.hitPoint) },
      radius: { value: spec.radius },
      axis: { value: new THREE.Vector3(...(spec.axis ?? [0, 0, 0])) },
      halfLength: { value: spec.halfLength ?? 0 },
      glowColor: { value: projectionTargetColor(spec) },
      opacity: { value: 0 },
    },
    vertexShader: `
      varying vec3 vWorldPosition;
      #include <clipping_planes_pars_vertex>
      void main() {
        vec4 worldPosition = modelMatrix * vec4(position, 1.0);
        vec4 mvPosition = viewMatrix * worldPosition;
        vWorldPosition = worldPosition.xyz;
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }
    `,
    fragmentShader: `
      uniform vec3 center;
      uniform float radius;
      uniform vec3 axis;
      uniform float halfLength;
      uniform vec3 glowColor;
      uniform float opacity;
      varying vec3 vWorldPosition;
      #include <clipping_planes_pars_fragment>
      void main() {
        #include <clipping_planes_fragment>
        vec3 displacement = vWorldPosition - center;
        if (halfLength > 0.0) {
          displacement -= axis * clamp(dot(displacement, axis), -halfLength, halfLength);
        }
        float radial = 1.0 - smoothstep(0.0, radius, length(displacement));
        float alpha = opacity * radial * radial;
        if (alpha < 0.002) discard;
        gl_FragColor = vec4(glowColor, alpha);
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthTest: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    clipping: spec.clippingPlanes.length > 0,
    clippingPlanes: [...spec.clippingPlanes],
    clipIntersection: spec.clipIntersection,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

function configureShadow(light: THREE.PointLight | THREE.SpotLight, mapSize: number): void {
  light.castShadow = false;
  light.shadow.autoUpdate = false;
  light.shadow.needsUpdate = true;
  light.shadow.mapSize.set(mapSize, mapSize);
  light.shadow.camera.near = 0.05;
  light.shadow.camera.far = light.distance;
  light.shadow.radius = 2;
  light.shadow.bias = -0.0008;
  light.shadow.normalBias = 0.025;
}

function resizeShadow(light: THREE.PointLight | THREE.SpotLight, size: number): void {
  const shadow = light.shadow;
  if (shadow.mapSize.x === size && shadow.mapSize.y === size) return;
  shadow.dispose();
  shadow.map = null;
  shadow.mapPass = null;
  shadow.mapSize.set(size, size);
  shadow.needsUpdate = true;
}

function colorDistance(a: THREE.Color, b: THREE.Color): number {
  return Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b));
}
