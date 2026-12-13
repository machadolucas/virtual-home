import * as THREE from "three";
import type { ClipGroups } from "./clipGroups";
import type { EquipmentLightProjectionSpec, EquipmentLightSpec } from "./equipmentLights";
import type { SceneIndex } from "./SceneIndex";
import { isVisibleUp } from "./applyVisibility";
import { nearestSurfaceHit } from "./surfaceBounds";

const POINT_RAYS: ReadonlyArray<readonly [string, THREE.Vector3]> = [
  ["floor", new THREE.Vector3(0, -1, 0)],
  ["east", new THREE.Vector3(1, -0.2, 0).normalize()],
  ["west", new THREE.Vector3(-1, -0.2, 0).normalize()],
  ["south", new THREE.Vector3(0, -0.2, 1).normalize()],
  ["north", new THREE.Vector3(0, -0.2, -1).normalize()],
];

interface CachedRayHit {
  rayId: string;
  hit: THREE.Intersection | null;
}

export interface EquipmentLightProjectionCache {
  targets?: THREE.Mesh[];
  hits: Map<string, { key: string; rays: CachedRayHit[] }>;
}

export function createEquipmentLightProjectionCache(): EquipmentLightProjectionCache {
  return { hits: new Map() };
}

/**
 * Approximate an overflow light on the exact physical faces its rays first reach. Every ray stops
 * at its nearest face even when that face is hidden or clipped, so a cut wall never becomes a
 * portal that illuminates the room beyond it.
 */
export function projectOverflowLight(
  spec: EquipmentLightSpec,
  index: SceneIndex,
  clip: ClipGroups,
  cache?: EquipmentLightProjectionCache,
): EquipmentLightProjectionSpec[] {
  const range = spec.optics?.rangeM ?? (spec.spot ? 8 : 5);
  const coneAngle = spec.optics?.angle ?? Math.PI / 7;
  const edgeAngle = spec.optics ? coneAngle * 0.74 : Math.PI / 10;
  const cacheKey = JSON.stringify([spec.spot, spec.position, spec.direction, range, edgeAngle]);
  const cached = cache?.hits.get(spec.id);
  let rayHits = cached?.key === cacheKey ? cached.rays : undefined;
  if (!rayHits) {
    const rays = spec.spot ? spotRays(spec.direction, edgeAngle) : POINT_RAYS;
    let targets = cache?.targets;
    if (!targets) {
      targets = [...index.surfaceMesh.values()];
      // The cache belongs to one physical pose. All overflow sources share it.
      for (const surface of targets) surface.updateWorldMatrix(true, false);
      if (cache) cache.targets = targets;
    }
    if (targets.length === 0) return [];
    rayHits = rays.map(([rayId, rayDirection]) => ({
      rayId,
      hit: firstPhysicalHit(spec.position, rayDirection, range, targets),
    }));
    cache?.hits.set(spec.id, { key: cacheKey, rays: rayHits });
  }

  const patches: EquipmentLightProjectionSpec[] = [];
  const usedSurfaces = new Set<string>();
  for (const { rayId, hit } of rayHits) {
    if (!hit || !(hit.object instanceof THREE.Mesh)) continue;
    const surfaceId = index.meshSurfaceId.get(hit.object) ?? null;
    const group = surfaceId ? index.clipGroupOf.get(surfaceId) ?? "site" : "site";
    if (
      index.hiddenGroups.has(group) ||
      !isVisibleUp(hit.object) ||
      !clip.keepsSurface(group, surfaceId, hit.point)
    ) continue;

    // One radial patch already shades the whole receiving face around the hit. Keep additional
    // cone/cardinal samples only when they reach another physical face.
    const surfaceKey = surfaceId ?? hit.object.uuid;
    if (usedSurfaces.has(surfaceKey)) continue;
    const reach = spec.optics ? receivingLight(spec, hit) : null;
    if (reach && reach.brightness < 0.004) continue;
    usedSurfaces.add(surfaceKey);

    const sourceMaterial = Array.isArray(hit.object.material)
      ? hit.object.material[0]
      : hit.object.material;
    patches.push({
      id: `${spec.id}:${rayId}:${surfaceKey}`,
      sourceId: spec.id,
      surfaceId,
      geometry: hit.object.geometry,
      matrixWorld: hit.object.matrixWorld.clone(),
      hitPoint: hit.point.toArray(),
      radius: spec.spot
        ? THREE.MathUtils.clamp(hit.distance * Math.tan(coneAngle), 0.3, 2.2)
        : THREE.MathUtils.clamp(0.8 + hit.distance * 0.3, 0.8, 2.4),
      color: spec.color,
      brightness: reach?.brightness ?? spec.brightness,
      axis: reach?.axis,
      halfLength: reach?.halfLength,
      clippingPlanes: sourceMaterial?.clippingPlanes ?? [],
      clipIntersection: sourceMaterial?.clipIntersection ?? false,
    });
  }
  return patches;
}

function receivingLight(spec: EquipmentLightSpec, hit: THREE.Intersection) {
  const optics = spec.optics!;
  const ray = new THREE.Vector3().subVectors(hit.point, new THREE.Vector3(...spec.position)).normalize();
  const normal = hit.face?.normal.clone()
    .applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld));
  const incident = normal ? Math.abs(ray.dot(normal)) : 1;
  const angle = spec.spot ? THREE.MathUtils.smoothstep(
    ray.dot(new THREE.Vector3(...spec.direction)),
    Math.cos(optics.angle),
    Math.cos(optics.angle * (1 - optics.penumbra)),
  ) : 1;
  const cutoff = Math.max(0, 1 - (hit.distance / optics.rangeM) ** 4) ** 2;
  const irradiance = spec.brightness * optics.intensity * incident * angle * cutoff /
    Math.max(0.15, hit.distance ** 2);
  const axis = optics.bar && normal ? new THREE.Vector3(...optics.bar.axis).projectOnPlane(normal) : null;
  return {
    brightness: irradiance / 8,
    halfLength: optics.bar && axis ? Math.min(3, optics.bar.lengthM / 2) * axis.length() : undefined,
    axis: axis?.normalize().toArray(),
  };
}

function firstPhysicalHit(
  origin: EquipmentLightSpec["position"],
  direction: THREE.Vector3,
  far: number,
  targets: THREE.Mesh[],
): THREE.Intersection | null {
  if (direction.lengthSq() < 0.0001) return null;
  const raycaster = new THREE.Raycaster(
    new THREE.Vector3(...origin),
    direction.clone().normalize(),
    0.03,
    far,
  );
  return nearestSurfaceHit(raycaster, targets);
}

function spotRays(direction: EquipmentLightSpec["direction"], edgeAngle: number): Array<readonly [string, THREE.Vector3]> {
  const forward = new THREE.Vector3(...direction);
  if (forward.lengthSq() < 0.0001) return [];
  forward.normalize();
  const reference = Math.abs(forward.y) < 0.9
    ? new THREE.Vector3(0, 1, 0)
    : new THREE.Vector3(1, 0, 0);
  const tangent = new THREE.Vector3().crossVectors(forward, reference).normalize();
  const bitangent = new THREE.Vector3().crossVectors(forward, tangent).normalize();
  const rays: Array<readonly [string, THREE.Vector3]> = [["center", forward]];
  for (let index = 0; index < 6; index++) {
    const angle = (index / 6) * Math.PI * 2;
    const edge = forward.clone().multiplyScalar(Math.cos(edgeAngle))
      .addScaledVector(tangent, Math.sin(edgeAngle) * Math.cos(angle))
      .addScaledVector(bitangent, Math.sin(edgeAngle) * Math.sin(angle))
      .normalize();
    rays.push([`edge-${index}`, edge]);
  }
  return rays;
}
