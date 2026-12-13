import * as THREE from "three";
import { lightVolumes } from "./lightBounds";

export type LocalLight = THREE.PointLight | THREE.SpotLight;
type Drawable = THREE.Mesh | THREE.Line | THREE.Points | THREE.Sprite;

/** Keep previous values, including the components of Three's mutable objects. No string keys,
 * rounding or hashes of the whole scene. Only a changed record needs its derived data rebuilt. */
export class Changes {
  private values: unknown[] = [];
  private cursor = 0;
  private dirty = false;

  add(value: unknown) {
    if (this.values[this.cursor] !== value) {
      this.values[this.cursor] = value;
      this.dirty = true;
    }
    this.cursor++;
  }

  array(values: ArrayLike<number>) {
    for (let i = 0; i < values.length; i++) this.add(values[i]);
  }

  planes(planes: THREE.Plane[] | null) {
    this.add(planes?.length);
    if (planes) for (const p of planes) {
      this.add(p.normal.x); this.add(p.normal.y); this.add(p.normal.z); this.add(p.constant);
    }
  }

  uniform(v: unknown) {
    if (v === null || typeof v !== "object") {
      this.add(v);
    } else if (v instanceof THREE.Color) {
      this.add(v.r); this.add(v.g); this.add(v.b);
    } else if (v instanceof THREE.Texture) {
      if (v.matrixAutoUpdate) v.updateMatrix();
      this.add(v); this.add(v.version); this.array(v.matrix.elements);
    } else if (v instanceof THREE.Matrix3 || v instanceof THREE.Matrix4) {
      this.array(v.elements);
    } else if (v instanceof THREE.Vector2 || v instanceof THREE.Vector3 || v instanceof THREE.Vector4) {
      this.add(v.x); this.add(v.y);
      if ("z" in v) this.add(v.z);
      if ("w" in v) this.add(v.w);
    } else if (Array.isArray(v)) {
      this.add(v.length);
      for (const item of v) this.uniform(item);
    } else if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
      this.array(v as unknown as ArrayLike<number>);
    } else this.add(v);
  }

  finish() {
    const changed = this.dirty || this.cursor !== this.values.length;
    this.values.length = this.cursor;
    this.cursor = 0;
    this.dirty = false;
    return changed;
  }
}

function depthState(c: Changes, material: THREE.Material) {
  const m = material as THREE.MeshStandardMaterial;
  c.add(m); c.add(m.visible); c.add(m.side); c.add(m.shadowSide); c.add(m.opacity);
  c.add(m.alphaTest); c.add(m.alphaHash); c.add(m.alphaToCoverage);
  c.uniform(m.alphaMap); c.uniform(m.map); c.uniform(m.displacementMap);
  c.add(m.displacementScale); c.add(m.displacementBias);
  c.add(m.userData.vhTreeCutHeight?.value);
  c.planes(m.clipShadows ? m.clippingPlanes : null);
}

function surfaceState(c: Changes, material: THREE.Material) {
  const m = material as THREE.MeshStandardMaterial;
  depthState(c, m);
  c.add(m.version); c.add(m.transparent); c.add(m.depthWrite); c.add(m.depthTest);
  c.add(m.blending); c.add(m.colorWrite); c.add(m.vertexColors); c.add(m.wireframe);
  c.add(m.polygonOffset); c.add(m.polygonOffsetFactor); c.add(m.polygonOffsetUnits);
  c.add(m.clipIntersection); c.add(m.clippingPlanes);
  // Selection changes emissive only. That term belongs entirely to the base pass.
  c.uniform(m.color);
  c.add(m.metalness); c.add(m.roughness); c.uniform(m.normalScale); c.add(m.bumpScale);
  c.uniform(m.normalMap); c.uniform(m.roughnessMap); c.uniform(m.metalnessMap);
  c.uniform(m.emissiveMap); c.uniform(m.aoMap); c.uniform(m.bumpMap); c.uniform(m.lightMap);
  c.uniform(m.envMap); c.add(m.envMapIntensity);
  if (material instanceof THREE.LineBasicMaterial) c.add(material.linewidth);
  if (material instanceof THREE.PointsMaterial) c.add(material.size);
  if (material instanceof THREE.SpriteMaterial) c.add(material.rotation);
  if (material instanceof THREE.ShaderMaterial) for (const key in material.uniforms) {
    c.add(key); c.uniform(material.uniforms[key]!.value);
  }
}

function attributeState(c: Changes, a?: THREE.BufferAttribute | THREE.InterleavedBufferAttribute) {
  c.add(a);
  c.add(a instanceof THREE.InterleavedBufferAttribute ? a.data.version : a?.version);
}

class Item {
  frame = 0;
  readonly box = new THREE.Box3();
  readonly pose = new Changes();
  readonly shape = new Changes();
  readonly depth = new Changes();
  readonly appearance = new Changes();
  caster = false;
  material: THREE.Material | THREE.Material[];
  constructor(readonly object: Drawable) { this.material = object.material; }
}

class Variants {
  frame = 0;
  readonly state = new Changes();
  direct?: THREE.Material;
  dark?: THREE.Material;
  dispose() {
    this.direct?.dispose(); this.dark?.dispose();
    this.direct = this.dark = undefined;
  }
}

const center = new THREE.Vector3();
function invalidateShadows(lights: readonly LocalLight[], box: THREE.Box3) {
  for (const l of lights) {
    if (l.shadow.needsUpdate || !l.castShadow) continue;
    // A cached spot depth map only covers its shadow camera. In particular a floor
    // above a downlight can be shown/hidden without changing a pixel in that map.
    if (l instanceof THREE.SpotLight && l.shadow.map && !box.isEmpty() &&
        !l.shadow.getFrustum().intersectsBox(box)) continue;
    if (!l.distance || box.isEmpty() || box.distanceToPoint(center.setFromMatrixPosition(l.matrixWorld)) <= l.distance)
      l.shadow.needsUpdate = true;
  }
}

/** Visible geometry has two independent lifetimes. Moving a caster affects depth in both its
 * old and new locations. Tint, normal maps and camera motion affect only screen-space colour. */
export class BatchState {
  private items = new Map<Drawable, Item>();
  private variants = new Map<THREE.Material, Variants>();
  private frame = 0;
  revision = 0;
  readonly lights: THREE.Light[] = [];
  cores?: THREE.Object3D;

  constructor(private readonly makeDirect: (source: THREE.Material) => THREE.Material,
    private readonly makeDark: (source: THREE.Material) => THREE.Material) {}

  update(scene: THREE.Scene, local: readonly LocalLight[], multi: boolean) {
    this.frame++;
    this.cores = undefined;
    this.lights.length = 0;
    let changed = false;
    let shadows = false;
    if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    scene.traverseVisible(o => {
      if (o instanceof THREE.Light) { this.lights.push(o); return; }
      if (o.name === "vh-live-emitting-cores") { this.cores = o; return; }
      if (!(o instanceof THREE.Mesh || o instanceof THREE.Line || o instanceof THREE.Points || o instanceof THREE.Sprite)) return;
      if (!multi && !o.castShadow) return;
      let item = this.items.get(o);
      if (!item) {
        this.items.set(o, item = new Item(o));
        changed = true;
      }
      item.frame = this.frame;
      item.material = o.material;
      const { pose, shape, depth, appearance } = item;
      const geom = o.geometry;
      pose.array(o.matrixWorld.elements); pose.add(o.layers.mask); shape.add(geom);
      attributeState(shape, geom.attributes.position);
      attributeState(pose, geom.index ?? undefined);
      pose.add(geom.drawRange.start); pose.add(geom.drawRange.count);
      if (o instanceof THREE.InstancedMesh) {
        shape.add(o.count); attributeState(shape, o.instanceMatrix);
        attributeState(appearance, o.instanceColor ?? undefined);
      }
      const edited = shape.finish();
      const moved = pose.finish() || edited;
      if (o.castShadow) {
        if (Array.isArray(o.material)) for (const m of o.material) depthState(depth, m);
        else depthState(depth, o.material);
      }
      const depthChanged = depth.finish();
      const shadowChanged = item.caster !== o.castShadow || (o.castShadow && (moved || depthChanged));
      if (shadowChanged && item.caster) invalidateShadows(local, item.box);
      if (moved) {
        // Only this drawable, never all descendants. Refit bounds for edited buffers.
        if (edited && !item.box.isEmpty()) geom.computeBoundingBox();
        if (o instanceof THREE.InstancedMesh) {
          if (edited || !o.boundingBox) o.computeBoundingBox();
          item.box.copy(o.boundingBox!);
        } else {
          if (!geom.boundingBox) geom.computeBoundingBox();
          item.box.copy(geom.boundingBox!);
        }
        item.box.applyMatrix4(o.matrixWorld);
        changed = true;
      }
      if (shadowChanged) {
        shadows = true;
        if (o.castShadow) invalidateShadows(local, item.box);
      }
      item.caster = o.castShadow;
      if (!multi) return;
      appearance.add(o.receiveShadow); appearance.add(o.renderOrder);
      for (const name in geom.attributes) {
        appearance.add(name); attributeState(appearance, geom.attributes[name]);
      }
      if (Array.isArray(o.material)) {
        for (const m of o.material) if (this.checkMaterial(appearance, m)) changed = true;
      } else if (this.checkMaterial(appearance, o.material)) changed = true;
      if (appearance.finish()) changed = true;
    });
    for (const [o, item] of this.items) if (item.frame !== this.frame) {
      if (item.caster) { invalidateShadows(local, item.box); shadows = true; }
      this.items.delete(o);
      changed = true;
    }
    if (changed) this.revision++;
    if (shadows) for (const l of this.lights)
      if (l instanceof THREE.DirectionalLight && l.castShadow) l.shadow.needsUpdate = true;
    return shadows;
  }

  private checkMaterial(c: Changes, m: THREE.Material) {
    c.add(m);
    c.add(m.userData.vhFinishRevision);
    c.planes(m.clippingPlanes);
    let pair = this.variants.get(m);
    if (!pair) {
      // The material owner disposes a model or overlay on removal. Merely switching
      // floors or dropping to a single pass keeps its compiled programs available.
      this.variants.set(m, pair = new Variants());
      m.addEventListener("dispose", this.releaseMaterial);
    }
    if (pair.frame === this.frame) return false;
    pair.frame = this.frame;
    surfaceState(pair.state, m);
    if (!pair.state.finish()) return false;
    pair.dispose();
    return true;
  }

  private releaseMaterial = ({ target }: { target: THREE.Material }) => {
    target.removeEventListener("dispose", this.releaseMaterial);
    this.variants.get(target)?.dispose();
    this.variants.delete(target);
  };

  private variant(m: THREE.Material, reaches: boolean) {
    const pair = this.variants.get(m)!;
    return reaches ? pair.direct ??= this.makeDirect(m) : pair.dark ??= this.makeDark(m);
  }

  apply(batch: readonly LocalLight[], stats: { litSurfaces: number; unlitSurfaces: number }, ranges = lightVolumes(batch)) {
    for (const { object, material, box } of this.items.values()) {
      let reaches = false;
      for (const range of ranges) if (box.intersectsBox(range.box) && box.intersectsSphere(range.sphere)) { reaches = true; break; }
      if (reaches) stats.litSurfaces++; else stats.unlitSurfaces++;
      object.material = Array.isArray(material) ? material.map(m => this.variant(m, reaches)) : this.variant(material, reaches);
    }
  }

  restore() {
    for (const { object, material } of this.items.values()) object.material = material;
  }

  resetVisibility() {
    this.items.clear(); this.lights.length = 0;
    this.cores = undefined;
  }

  clear() {
    for (const target of this.variants.keys()) this.releaseMaterial({ target });
    this.resetVisibility();
  }
}
