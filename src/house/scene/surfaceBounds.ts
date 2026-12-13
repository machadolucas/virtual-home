import * as THREE from "three";

// Static model surfaces are often long thin rectangles. A bounding sphere
// enclosing one wall can overlap several point-light faces and nearby rooms.
const bounds = new WeakMap<THREE.Object3D, () => THREE.Box3 | null>();

export function installSurfaceBounds(mesh: THREE.Mesh) {
  if (mesh.type !== "Mesh" || mesh instanceof THREE.InstancedMesh || mesh instanceof THREE.BatchedMesh ||
      mesh.morphTargetInfluences || bounds.has(mesh)) return;
  const geometry = mesh.geometry;
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  if (!geometry.boundingBox || geometry.boundingBox.isEmpty()) return;
  const pose = new THREE.Matrix4();
  const box = new THREE.Box3();
  const world = () => {
    if (mesh.geometry !== geometry || !geometry.boundingBox) return null;
    if (box.isEmpty() || !pose.equals(mesh.matrixWorld)) {
      pose.copy(mesh.matrixWorld);
      box.copy(geometry.boundingBox).applyMatrix4(pose).expandByScalar(1e-5);
    }
    return box;
  };
  bounds.set(mesh, world);
  mesh.intersectsFrustum = frustum => {
    const current = world();
    return current ? frustum.intersectsBox(current) : frustum.intersectsObject(mesh);
  };
}

/** Visit potential surfaces front to back. A rejected cutaway hit must never
 * shorten the ray. Preserve input order for coincident faces and use the native
 * Three raycast for actual triangle, normal and instance information. */
export function nearestSurfaceHit(raycaster: THREE.Raycaster, objects: readonly THREE.Object3D[],
  keep?: (hit: THREE.Intersection) => boolean): THREE.Intersection | null {
  const { ray } = raycaster;
  const point = new THREE.Vector3();
  const candidates: { object: THREE.Object3D; order: number; near: number }[] = [];
  for (let order = 0; order < objects.length; order++) {
    const object = objects[order]!;
    const box = bounds.get(object)?.();
    let near = 0;
    if (box && !box.containsPoint(ray.origin)) {
      if (!ray.intersectBox(box, point)) continue;
      near = point.distanceTo(ray.origin);
      if (near > raycaster.far) continue;
    }
    candidates.push({ object, order, near });
  }
  candidates.sort((a, b) => a.near - b.near);
  const hits: THREE.Intersection[] = [];
  let best: THREE.Intersection | null = null;
  let bestOrder = Infinity;
  for (const { object, order, near } of candidates) {
    if (best && near > best.distance) break;
    hits.length = 0;
    raycaster.intersectObject(object, false, hits);
    for (const hit of hits) {
      if (best && (hit.distance > best.distance || (hit.distance === best.distance && order >= bestOrder))) break;
      if (keep && !keep(hit)) continue;
      best = hit;
      bestOrder = order;
      break;
    }
  }
  return best;
}
