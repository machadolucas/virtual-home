import * as THREE from "three";
import { automaticFinish, FINISH_REPEATS, sameFinish, type FinishKind, type SurfaceFinish } from "../model/surfaceFinish";
import type { AssetEntry, SceneIndex } from "./SceneIndex";

export function patternTransform(finish: SurfaceFinish): THREE.Vector4 {
  const [nx, ny] = FINISH_REPEATS[finish.kind] ?? [1, 1];
  const a = THREE.MathUtils.degToRad(finish.rotationDeg);
  const x = 1 / (nx * finish.widthM), y = 1 / (ny * finish.heightM);
  return new THREE.Vector4(x * Math.cos(a), x * Math.sin(a), -y * Math.sin(a), y * Math.cos(a));
}

const active = new WeakSet<THREE.Material>();
export function hasSurfaceFinish(material: THREE.Material) { return active.has(material); }

/** Project in the model's original metre frame. No UV buffer, per-fragment noise, extra geometry
 * or changes to the immutable GLB. The authored pose stays fixed throughout an explode or edit. */
const projection = `
  vec3 vhP = (vhPhysical * vec4(position, 1.0)).xyz;
  vec3 vhN = normalize(vhNormal * normal);
  vec2 vhPlane = vhP.xz;
  if (abs(vhN.y) < 0.98) {
    vec3 vhAcross = normalize(vec3(vhN.z, 0.0, -vhN.x));
    vec3 vhUp = cross(vhN, vhAcross);
    vhPlane = vec2(dot(vhP, vhAcross), dot(vhP, vhUp));
  }
  vhSurface = vec3(dot(vhPlane, vhPattern.xy), dot(vhPlane, vhPattern.zw), vhP.y - vhFloor);
`;

// Recover the tangent frame only for full-detail views. The slopes come from the same
// mip-filtered fetch as the base colour, so grout, board edges and highlights fade together.
const relief = `
  if (vhRelief > 0.0) {
    vec3 vhTx = cross(dFdy(-vViewPosition), normal);
    vec3 vhTy = cross(normal, dFdx(-vViewPosition));
    vec2 vhDx = dFdx(vhSurface.xy), vhDy = dFdy(vhSurface.xy);
    vec3 vhT = vhTx * vhDx.x + vhTy * vhDy.x;
    vec3 vhB = vhTx * vhDx.y + vhTy * vhDy.y;
    vec2 vhScale = inversesqrt(max(vec2(dot(vhT, vhT), dot(vhB, vhB)), vec2(1e-16)));
    vec2 vhSlope = (vhSample.ba - vec2(0.5)) * vhScale * vhRelief;
    normal = normalize(normal + vhT * vhSlope.x + vhB * vhSlope.y);
  }
`;

class Binding {
  private readonly originalCompile;
  private readonly originalKey;
  private readonly uniforms;
  private readonly compile: THREE.Material["onBeforeCompile"];
  private readonly key;
  applied: SurfaceFinish | null = null;

  constructor(readonly id: string, readonly material: THREE.MeshStandardMaterial,
    readonly automatic: SurfaceFinish, physical: THREE.Matrix4, floor: number | undefined, detail: THREE.Uniform<number>) {
    this.originalCompile = material.onBeforeCompile;
    this.originalKey = material.customProgramCacheKey;
    // The default Three cache key inspects onBeforeCompile. Capture it before wrapping.
    const baseKey = material.customProgramCacheKey();
    this.key = () => "vh-finish-v1:" + baseKey;
    this.uniforms = {
      vhPhysical: new THREE.Uniform(physical.clone()),
      vhNormal: new THREE.Uniform(new THREE.Matrix3().getNormalMatrix(physical)),
      vhPattern: new THREE.Uniform(new THREE.Vector4()),
      vhFloor: new THREE.Uniform(floor ?? -1e5),
      vhFinishMap: new THREE.Uniform<THREE.Texture | null>(null),
      vhRelief: detail,
    };
    this.compile = (shader, renderer) => {
      this.originalCompile.call(material, shader, renderer);
      Object.assign(shader.uniforms, this.uniforms);
      shader.vertexShader = `varying vec3 vhSurface;
        uniform mat4 vhPhysical;
        uniform mat3 vhNormal;
        uniform vec4 vhPattern;
        uniform float vhFloor;
        ` + shader.vertexShader.replace("#include <project_vertex>", "#include <project_vertex>\n" + projection);
      shader.fragmentShader = `varying vec3 vhSurface;
        uniform sampler2D vhFinishMap;
        uniform float vhRelief;
        ` + shader.fragmentShader
        .replace("#include <color_fragment>", `#include <color_fragment>
          vec4 vhSample = texture2D(vhFinishMap, vhSurface.xy);
          diffuseColor.rgb *= 2.0 * vhSample.r;`)
        .replace("#include <roughnessmap_fragment>", `#include <roughnessmap_fragment>
          roughnessFactor = vhSample.g;`)
        .replace("#include <normal_fragment_maps>", "#include <normal_fragment_maps>\n" + relief)
        .replace("#include <aomap_fragment>", `#include <aomap_fragment>
          reflectedLight.indirectDiffuse *= 0.84 + 0.16 * smoothstep(0.0, 0.16, abs(vhSurface.z));`);
    };
  }

  setFinish(finish: SurfaceFinish | null, texture: THREE.Texture | null) {
    if (sameFinish(finish, this.applied) && this.uniforms.vhFinishMap.value === texture) return;
    const changeProgram = !!this.applied !== !!finish;
    if (finish && texture) {
      this.uniforms.vhPattern.value.copy(patternTransform(finish));
      this.material.onBeforeCompile = this.compile;
      this.material.customProgramCacheKey = this.key;
      active.add(this.material);
    } else {
      this.material.onBeforeCompile = this.originalCompile;
      this.material.customProgramCacheKey = this.originalKey;
      active.delete(this.material);
    }
    this.uniforms.vhFinishMap.value = texture;
    this.applied = finish;
    // The map and pattern are uniforms shared with the direct-light variant. Swapping
    // them dirties colour caches without recreating materials or recompiling shaders.
    if (changeProgram) this.material.needsUpdate = true;
    else this.material.userData.vhFinishRevision = (this.material.userData.vhFinishRevision ?? 0) + 1;
  }
}

interface Options {
  finishes: Record<string, SurfaceFinish>;
  enhancedRendering: boolean;
  performanceMode: boolean;
  immersiveLowDetail: boolean;
  immersiveMode: string | null;
}

type Load = (kind: FinishKind, ready: (texture: THREE.Texture) => void, failed: () => void) => void;

const loadTexture: Load = (kind, ready, failed) => {
  const image = new Image();
  image.decoding = "async";
  image.fetchPriority = "low";
  image.src = `/finishes/${kind}.png`;
  void image.decode().then(() => ready(new THREE.Texture(image)), () => {
    console.warn(`[house] Could not load the ${kind} finish`);
    failed();
  });
};

/** One owner for the whole viewer, including optional tiers and direct light passes.
 * Existing colours, authored texture maps and scan references are never overwritten. */
export class SurfaceFinishes {
  private readonly bindings: Binding[] = [];
  private readonly maps = new Map<FinishKind, THREE.Texture | null>();
  private readonly neutral = new THREE.DataTexture(new Uint8Array([128, 232, 128, 128]), 1, 1);
  private readonly detail = new THREE.Uniform(1);
  private disposed = false;
  private moving = false;
  private phone = false;

  constructor(private readonly read: () => Options, private readonly invalidate: () => void,
    private readonly anisotropy: number, private readonly load: Load = loadTexture) {
    this.neutral.needsUpdate = true;
  }

  add(index: SceneIndex, entry: AssetEntry) {
    if (index.manifest.assets.get(entry.id)?.kind === "scan-reference") return;
    entry.root.updateWorldMatrix(true, true);
    for (const mesh of entry.meshes) {
      const id = index.meshSurfaceId.get(mesh);
      const surface = id && index.manifest.surfaces.get(id);
      const m = mesh.material;
      if (!id || !surface || !(m instanceof THREE.MeshStandardMaterial) || !mesh.geometry.attributes.normal) continue;
      const floor = surface.kind === "wall" && surface.roomId
        ? index.manifest.rooms.get(surface.roomId)?.floorElevation : undefined;
      const binding = new Binding(id, m, automaticFinish(surface, index.manifest), mesh.matrixWorld, floor, this.detail);
      this.bindings.push(binding);
      this.update(binding, this.read());
    }
  }

  private update(b: Binding, state: Options) {
    const edited = state.finishes[b.id];
    const f = edited ?? b.automatic;
    if (!state.enhancedRendering || state.immersiveLowDetail || (state.immersiveMode && state.immersiveMode !== "vr") ||
        f.kind === "plain" || (!edited && (b.material.map || b.material.normalMap || b.material.roughnessMap))) {
      b.setFinish(null, null);
      return;
    }
    if (!this.maps.has(f.kind)) {
      // Start with one neutral texel so the very first frame already uses the
      // final shader. Only bindings waiting for this specific map need touching.
      this.maps.set(f.kind, this.neutral);
      this.load(f.kind, map => {
        if (this.disposed) { map.dispose(); return; }
        map.wrapS = map.wrapT = THREE.RepeatWrapping;
        map.colorSpace = THREE.NoColorSpace;
        map.flipY = false;
        map.anisotropy = Math.max(1, Math.min(this.anisotropy, 8));
        map.minFilter = THREE.LinearMipmapLinearFilter;
        map.needsUpdate = true;
        this.setMap(f.kind, map);
      }, () => this.setMap(f.kind, null));
    }
    const map = this.maps.get(f.kind) ?? null;
    b.setFinish(map ? f : null, map);
  }

  private setMap(kind: FinishKind, map: THREE.Texture | null) {
    if (this.disposed) return;
    this.maps.set(kind, map);
    let changed = false;
    for (const binding of this.bindings) {
      if (binding.applied?.kind !== kind) continue;
      binding.setFinish(map ? binding.applied : null, map);
      changed = true;
    }
    if (changed) this.invalidate();
  }

  sync(phone = this.phone) {
    this.phone = phone;
    const state = this.read();
    this.setMoving(this.moving);
    for (const b of this.bindings) this.update(b, state);
    this.invalidate();
  }

  setMoving(moving: boolean) {
    this.moving = moving;
    const state = this.read();
    this.detail.value = moving || this.phone || state.performanceMode || state.immersiveMode ? 0 : 1;
  }

  dispose() {
    this.disposed = true;
    for (const b of this.bindings) b.setFinish(null, null);
    this.bindings.length = 0;
    this.neutral.dispose();
    for (const texture of this.maps.values()) if (texture !== this.neutral) texture?.dispose();
    this.maps.clear();
  }
}
