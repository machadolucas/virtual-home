import * as THREE from "three";
import { afterEach, expect, it, vi } from "vitest";
import { EquipmentOcclusionCache } from "@/house/scene/equipmentOcclusionCache";
import { buildScene } from "./sceneFromGlb";
import { FIXTURE_DIR } from "./glb";

afterEach(() => vi.useRealTimers());
it("shares mount queries, caps camera updates, and schedules only one trailing frame", () => {
  vi.useFakeTimers();
  const { index, clip } = buildScene(FIXTURE_DIR);
  const cache = new EquipmentOcclusionCache();
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(2,8,2); camera.lookAt(2,0,2); camera.updateMatrixWorld();
  const invalidate = vi.fn();
  const point = new THREE.Vector3(1,1,1);
  cache.beginFrame(index,clip,camera,0,invalidate,0);
  cache.isOccluded(point);cache.isOccluded(point.clone());
  expect(cache.queries).toBe(1);
  cache.beginFrame(index,clip,camera,0,invalidate,1);
  expect(cache.batches).toBe(1);
  for (let now=2;now<100;now++) {
    camera.position.x+=0.01;camera.updateMatrixWorld();
    cache.beginFrame(index,clip,camera,0,invalidate,now);
    cache.isOccluded(point);
  }
  expect(cache.queries).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(100);
  expect(invalidate).toHaveBeenCalledTimes(1);
  cache.beginFrame(index,clip,camera,0,invalidate,100);
  cache.isOccluded(point);
  expect(cache.batches).toBe(2);
  expect(cache.queries).toBe(2);
  cache.beginFrame(index,clip,camera,1,invalidate,101);
  expect(cache.batches).toBe(3); // visibility/cuts bypass the camera throttle
  vi.advanceTimersByTime(1000);
  expect(invalidate).toHaveBeenCalledTimes(1);
  cache.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("reuses blocker bounds across camera samples, including uncached mounts during motion", () => {
  vi.useFakeTimers();
  const { index, clip } = buildScene(FIXTURE_DIR);
  index.surfaceMesh.clear();
  index.clipGroupOf.clear();
  const wall = new THREE.Mesh(new THREE.BoxGeometry(1, 4, 0.2), new THREE.MeshBasicMaterial());
  index.surfaceMesh.set("wall", wall);
  index.clipGroupOf.set("wall", "f-lower");
  const transforms = vi.spyOn(wall, "updateWorldMatrix");
  const cache = new EquipmentOcclusionCache();
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 0, 5);
  const invalidate = vi.fn();

  cache.beginFrame(index, clip, camera, 0, invalidate, 0);
  expect(cache.isOccluded(new THREE.Vector3(0, 0, -1))).toBe(true);
  camera.position.x = 5;
  cache.beginFrame(index, clip, camera, 0, invalidate, 30);
  // The target enters the overlay after the camera moved. It must still be tested at the sampled pose.
  expect(cache.isOccluded(new THREE.Vector3(0, 0.1, -1))).toBe(true);
  cache.beginFrame(index, clip, camera, 0, invalidate, 100);
  expect(cache.isOccluded(new THREE.Vector3(0, 0.1, -1))).toBe(false);
  expect(transforms).toHaveBeenCalledTimes(1);

  // A scene change bypasses the camera throttle and rebuilds the blocker bounds.
  wall.position.x = 1;
  cache.beginFrame(index, clip, camera, 1, invalidate, 110);
  expect(cache.isOccluded(new THREE.Vector3(0, 0.1, -1))).toBe(true);
  expect(transforms).toHaveBeenCalledTimes(2);
  cache.dispose();
});
