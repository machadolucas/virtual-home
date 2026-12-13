import * as THREE from "three";
import { isVisibleUp } from "./applyVisibility";
import type { SceneIndex } from "./SceneIndex";

// Three uses the view camera's layers for shadows unless the shadow camera has
// an extra layer. Keep layer zero for dynamic casters and reserve one for depth.
const DEPTH_LAYER = 30;
const CELL = 6;
const MAX_VERTICES = 250_000;

function eligible(m: THREE.Mesh): m is THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial> {
  const mat = m.material;
  const g = m.geometry;
  return m.type === "Mesh" && !(m instanceof THREE.InstancedMesh) && !(m instanceof THREE.BatchedMesh) &&
    !m.matrixAutoUpdate && m.layers.mask === 1 &&
    !m.customDepthMaterial && !m.customDistanceMaterial && !m.morphTargetInfluences &&
    mat instanceof THREE.MeshStandardMaterial && !mat.transparent && !mat.alphaTest &&
    !mat.alphaHash && !mat.alphaToCoverage && !mat.displacementMap && !mat.wireframe &&
    !mat.clipShadows && mat.shadowSide === null && !mat.userData.vhTreeCutHeight &&
    !g.drawRange.start && g.drawRange.count === Infinity &&
    !!g.index && g.attributes.position instanceof THREE.BufferAttribute &&
    g.attributes.position.itemSize === 3 && g.attributes.position.array instanceof Float32Array &&
    g.attributes.position.count <= 4096 && g.index.count <= 24576;
}

/** All members have the same transform. Copy the original triangle positions
 * and winding verbatim. Normals, colours and finish maps are unused for depth. */
function depthGeometry(members: THREE.Mesh[]): THREE.BufferGeometry {
  const vertices = members.reduce((n, m) => n + m.geometry.attributes.position!.count, 0);
  const elements = members.reduce((n, m) => n + m.geometry.index!.count, 0);
  const positions = new Float32Array(vertices * 3);
  const indices = vertices < 65535 ? new Uint16Array(elements) : new Uint32Array(elements);
  let v = 0, e = 0;
  for (const { geometry } of members) {
    const position = geometry.attributes.position as THREE.BufferAttribute;
    positions.set(position.array, v * 3);
    const index = geometry.index!;
    for (let i = 0; i < index.count; i++) indices[e++] = v + index.getX(i);
    v += position.count;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  return geometry;
}

class Cell {
  private previous: THREE.Mesh[] = [];
  private mesh?: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private box = new THREE.Box3();
  constructor(private readonly members: THREE.Mesh[], private readonly side: THREE.Side) {}

  prepare(group: THREE.Group, originals: THREE.Mesh[]) {
    const visible: THREE.Mesh[] = [];
    for (const mesh of this.members) {
      if (!mesh.castShadow || !isVisibleUp(mesh) || !eligible(mesh) ||
          !mesh.material.visible || mesh.material.side !== this.side) continue;
      if (visible.length && !visible[0]!.matrixWorld.equals(mesh.matrixWorld)) continue;
      visible.push(mesh);
    }
    if (this.mesh) this.mesh.visible = false;
    if (visible.length < 2) return;

    // Model buffers are immutable for the life of a SceneIndex. Exploding a
    // floor changes the common world matrix without touching these buffers.
    if (!this.mesh || this.previous.length !== visible.length || this.previous.some((m, i) => m !== visible[i])) {
      const geometry = depthGeometry(visible);
      if (!this.mesh) {
        this.mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: this.side }));
        this.mesh.layers.set(DEPTH_LAYER);
        this.mesh.castShadow = true;
        this.mesh.matrixAutoUpdate = this.mesh.matrixWorldAutoUpdate = false;
        this.mesh.intersectsFrustum = frustum => frustum.intersectsBox(this.box);
        group.add(this.mesh);
      } else {
        this.mesh.geometry.dispose();
        this.mesh.geometry = geometry;
      }
      this.previous = visible;
    }
    this.mesh.visible = true;
    this.mesh.matrixWorld.copy(visible[0]!.matrixWorld);
    this.box.copy(this.mesh.geometry.boundingBox!).applyMatrix4(this.mesh.matrixWorld).expandByScalar(1e-5);
    for (const m of visible) { originals.push(m); m.castShadow = false; }
  }

  dispose() {
    this.mesh?.geometry.dispose();
    this.mesh?.material.dispose();
  }
}

function collectCells(index: SceneIndex): Cell[] {
  const buckets = new Map<string, { side: THREE.Side; meshes: THREE.Mesh[] }>();
  const center = new THREE.Vector3(), span = new THREE.Vector3();
  let vertices = 0, indices = 0;
  for (const [id, mesh] of index.surfaceMesh) {
    if (!mesh.castShadow || !eligible(mesh) || mesh.userData.vhPlacementId) continue;
    const g = mesh.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    g.boundingBox!.getSize(span);
    if (Math.max(span.x, span.y, span.z) > 6) continue;
    vertices += g.attributes.position!.count;
    indices += g.index!.count;
    if (vertices > MAX_VERTICES || indices > MAX_VERTICES * 6) break;
    g.boundingBox!.getCenter(center);
    const side = mesh.material.side;
    const key = [index.clipGroupOf.get(id), side, Math.floor(center.x / CELL),
      Math.floor(center.y / CELL), Math.floor(center.z / CELL)].join("/");
    let bucket = buckets.get(key);
    if (!bucket) buckets.set(key, bucket = { side, meshes: [] });
    bucket.meshes.push(mesh);
  }
  return [...buckets.values()].filter(b => b.meshes.length > 1).map(b => new Cell(b.meshes, b.side));
}

/** Only installed around submissions that update PCF maps. The view and
 * raycasters see the original meshes, never the temporary shadow layer. */
export class ShadowBatches {
  private index?: SceneIndex;
  private assetCount = 0;
  private cells: Cell[] = [];
  private readonly group = new THREE.Group();
  private readonly originals: THREE.Mesh[] = [];
  private readonly cameras: THREE.Camera[] = [];

  prepare(scene: THREE.Scene, index: SceneIndex, camera: THREE.Camera) {
    if (camera.layers.mask !== 1) return;
    if (index !== this.index || index.assets.size !== this.assetCount) {
      this.dispose();
      this.index = index;
      this.assetCount = index.assets.size;
      this.cells = collectCells(index);
    }
    if (!this.cells.length) return;
    const cameras: THREE.Camera[] = [];
    scene.traverseVisible(o => {
      if (o.castShadow && (o instanceof THREE.PointLight || o instanceof THREE.SpotLight ||
          o instanceof THREE.DirectionalLight)) cameras.push(o.shadow.camera);
    });
    if (!cameras.length || cameras.some(c => c.layers.mask !== 1)) return;
    for (const cell of this.cells) cell.prepare(this.group, this.originals);
    if (!this.originals.length) return;
    for (const c of cameras) { c.layers.enable(DEPTH_LAYER); this.cameras.push(c); }
    scene.add(this.group);
  }

  restore() {
    if (!this.originals.length) return;
    this.group.removeFromParent();
    for (const mesh of this.originals) mesh.castShadow = true;
    for (const c of this.cameras) c.layers.disable(DEPTH_LAYER);
    this.originals.length = this.cameras.length = 0;
  }

  dispose() {
    this.restore();
    for (const cell of this.cells) cell.dispose();
    this.group.clear();
    this.cells.length = 0;
    this.index = undefined;
  }
}
