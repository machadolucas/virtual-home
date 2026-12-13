import * as THREE from "three";
import type { LocalLight } from "./batchState";

export interface LightVolume { sphere: THREE.Sphere; box: THREE.Box3 }

// Maximum projection of a unit vector in the beam onto one signed axis.
// The axis itself can be inside the cone. Otherwise its maximum is on the rim.
function extent(axis: number, cosine: number, sine: number) {
  return axis >= cosine ? 1 : Math.max(0, axis * cosine + Math.sqrt(Math.max(0, 1 - axis * axis)) * sine);
}

export function lightVolumes(batch: readonly LocalLight[]): LightVolume[] {
  const ranges: LightVolume[] = [];
  for (const light of batch) {
    if (!light.intensity) continue;
    const origin = new THREE.Vector3().setFromMatrixPosition(light.matrixWorld);
    const r = light.distance || Infinity;
    const sphere = new THREE.Sphere(origin, r);
    const box = sphere.getBoundingBox(new THREE.Box3());
    if (light instanceof THREE.SpotLight && Number.isFinite(r) && light.angle >= 0 && light.angle <= Math.PI / 2) {
      const direction = new THREE.Vector3().setFromMatrixPosition(light.target.matrixWorld).sub(origin);
      if (direction.lengthSq() > 1e-12) {
        direction.normalize();
        const c = Math.cos(light.angle), s = Math.sin(light.angle);
        for (const axis of ["x", "y", "z"] as const) {
          box.min[axis] = origin[axis] - r * extent(-direction[axis], c, s) - 1e-4;
          box.max[axis] = origin[axis] + r * extent(direction[axis], c, s) + 1e-4;
        }
      }
    }
    ranges.push({ sphere, box });
  }
  return ranges;
}
