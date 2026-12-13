import * as THREE from "three";
import { expect, it, vi } from "vitest";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import { createSceneIndex } from "@/house/scene/SceneIndex";
import { BatchedLighting } from "@/house/scene/batchedLighting";
import { ShadowBatches } from "@/house/scene/shadowBatches";
import { installSurfaceBounds, nearestSurfaceHit } from "@/house/scene/surfaceBounds";
import { FIXTURE_DIR, loadManifest } from "./glb";

function fixture() {
  const index = createSceneIndex(buildManifestIndex(loadManifest(FIXTURE_DIR)));
  const scene = new THREE.Scene();
  const floor = new THREE.Group();
  const camera = new THREE.PerspectiveCamera();
  const point = new THREE.PointLight(), spot = new THREE.SpotLight(), sun = new THREE.DirectionalLight();
  for (const light of [point, spot, sun]) light.castShadow = true;
  scene.add(floor, point, spot, sun);
  const surfaces = [1, 2, 3, 4].map(x => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1).translate(x, 1, 2),
      new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = true;
    floor.add(mesh);
    index.surfaceMesh.set(String(x), mesh);
    index.clipGroupOf.set(String(x), "f-lower");
    installSurfaceBounds(mesh);
    return mesh;
  });
  scene.updateMatrixWorld();
  const casters = () => {
    const draws: THREE.Mesh[] = [];
    scene.traverseVisible(object => {
      if (object instanceof THREE.Mesh && object.castShadow && object.layers.test(point.shadow.camera.layers)) draws.push(object);
    });
    return draws;
  };
  return { scene, index, camera, point, spot, sun, floor, surfaces, casters };
}

function triangles(meshes: THREE.Mesh[]) {
  return meshes.flatMap(mesh => {
    const { index, attributes } = mesh.geometry;
    return Array.from({ length: index!.count }, (_, i) =>
      new THREE.Vector3().fromBufferAttribute(attributes.position!, index!.getX(i)).applyMatrix4(mesh.matrixWorld).toArray());
  });
}

it("submits identical triangles on a shadow-only layer and reuses their buffers across an explode", () => {
  const { scene, index, camera, point, spot, sun, floor, surfaces, casters } = fixture();
  const depth = new ShadowBatches();
  const before = triangles(casters());
  depth.prepare(scene, index, camera);
  expect(casters()).toHaveLength(1);
  expect(triangles(casters())).toEqual(before);
  const proxy = casters()[0]!;
  expect(proxy.layers.test(camera.layers)).toBe(false);
  for (const light of [point, spot, sun]) expect(proxy.layers.test(light.shadow.camera.layers)).toBe(true);
  expect(surfaces.every(m => m.visible && m.layers.test(camera.layers))).toBe(true);
  const geometry = proxy.geometry;
  const dispose = vi.spyOn(geometry, "dispose");
  depth.restore();
  expect(casters()).toEqual(surfaces);
  floor.position.y += 3;
  scene.updateMatrixWorld();
  const moved = triangles(casters());
  depth.prepare(scene, index, camera);
  expect(casters()[0]?.geometry).toBe(geometry);
  expect(triangles(casters())).toEqual(moved);
  depth.dispose();
  expect(dispose).toHaveBeenCalledOnce();
  expect(casters()).toEqual(surfaces);
  for (const light of [point, spot, sun]) expect(light.shadow.camera.layers.mask).toBe(1);
});

it("respects partial visibility, separate transforms, specialised materials and custom camera masks", () => {
  const { scene, index, camera, spot, surfaces, casters } = fixture();
  const depth = new ShadowBatches();
  depth.prepare(scene, index, camera);
  depth.restore();
  surfaces[2]!.visible = false;
  surfaces[3]!.material.alphaTest = 0.3;
  depth.prepare(scene, index, camera);
  expect(casters()).toHaveLength(2);
  expect(casters()).toContain(surfaces[3]);
  const combined = casters().find(c => !c.layers.test(camera.layers))!;
  expect(triangles([combined])).toEqual(triangles(surfaces.slice(0, 2)));
  depth.restore();
  surfaces[1]!.position.y = 5;
  surfaces[1]!.updateMatrix();
  scene.updateMatrixWorld();
  depth.prepare(scene, index, camera);
  expect(casters()).toHaveLength(3);
  depth.restore();
  surfaces[2]!.visible = true;
  spot.shadow.camera.layers.enable(2);
  depth.prepare(scene, index, camera);
  expect(casters()).toEqual(surfaces);
  depth.dispose();
  expect(spot.shadow.camera.layers.mask).toBe(5);
});

it("restores normal shadow layers and world updates even when a submission fails", () => {
  const { scene, index, camera, point, casters, surfaces } = fixture();
  const renderer = {
    xr: { isPresenting: false },
    shadowMap: { enabled: true, needsUpdate: true, type: THREE.PCFShadowMap },
    getContext: () => ({ getContextAttributes: () => ({ antialias: false }) }),
    render() {
      expect(scene.matrixWorldAutoUpdate).toBe(false);
      expect(casters()).toHaveLength(1);
      throw new Error("failed submission");
    },
  } as unknown as THREE.WebGLRenderer;
  const lighting = new BatchedLighting(renderer, scene, () => ({ enabled: false, size: 2, lights: [], index }));
  expect(() => renderer.render(scene, camera)).toThrow("failed submission");
  expect(scene.matrixWorldAutoUpdate).toBe(true);
  expect(point.shadow.camera.layers.mask).toBe(1);
  expect(casters()).toEqual(surfaces);
  lighting.dispose();
});

it("visits nearby surfaces first but keeps looking past clipped hits, ties and moving floors", () => {
  const { surfaces, floor, scene } = fixture();
  const ray = new THREE.Raycaster(new THREE.Vector3(0, 1, 2), new THREE.Vector3(1, 0, 0));
  const remote = vi.spyOn(surfaces[3]!, "raycast");
  const hit = nearestSurfaceHit(ray, [...surfaces].reverse(), h => h.object !== surfaces[0]);
  expect(hit?.object).toBe(surfaces[1]);
  expect(remote).not.toHaveBeenCalled();
  const first = surfaces[0]!;
  const same = first.clone();
  expect(nearestSurfaceHit(ray, [first, same])?.object).toBe(first);
  expect(nearestSurfaceHit(ray, [same, first])?.object).toBe(same);
  ray.ray.origin.x = 1;
  expect(nearestSurfaceHit(ray, surfaces)?.object).toBe(first);
  floor.position.y = 3;
  scene.updateMatrixWorld();
  expect(nearestSurfaceHit(ray, surfaces)).toBeNull();
  ray.ray.origin.y += 3;
  expect(nearestSurfaceHit(ray, surfaces)?.object).toBe(first);
});
