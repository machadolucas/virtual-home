import * as THREE from "three";
import { expect, it, vi } from "vitest";
import { activeLightBatches, BatchedLighting, directLightMaterial, lightRect } from "@/house/scene/batchedLighting";
import { BatchState } from "@/house/scene/batchState";
import { lightVolumes } from "@/house/scene/lightBounds";

/** Exercise the real render interceptor, scene and targets. Only the GPU submission is a spy. */
function harness() {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 200);
  camera.position.z = 16;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  mesh.castShadow = true;
  mesh.material.clippingPlanes = [new THREE.Plane()];
  const sun = new THREE.DirectionalLight();
  sun.castShadow = true;
  const lights = [-4, 0, 4].map(x => {
    const l = new THREE.PointLight(0xffcc88, 1, 2);
    l.castShadow = true;
    l.position.x = x;
    return l;
  });
  scene.add(mesh, sun, ...lights);
  const draws: { lights: number[]; sun: boolean; scissor: boolean; shadow: boolean; maps: number[]; samples?: number }[] = [];
  let target: THREE.WebGLRenderTarget | null = null;
  let fail = false;
  const renderer = {
    render(s: THREE.Scene) {
      if (s !== scene) return;
      draws.push({ lights: lights.flatMap((l, i) => l.visible ? [i] : []), sun: sun.visible,
        maps: lights.flatMap((l, i) => l.visible && l.shadow.needsUpdate && renderer.shadowMap.needsUpdate ? [i] : []),
        samples: target?.samples,
        scissor: !!target?.scissorTest, shadow: renderer.shadowMap.needsUpdate });
      if (!sun.visible && fail) throw new Error("driver failure");
      if (renderer.shadowMap.needsUpdate)
        for (const l of [sun, ...lights]) if (l.visible) l.shadow.needsUpdate = false;
      renderer.shadowMap.needsUpdate = false;
    },
    xr: { isPresenting: false }, extensions: { has: () => true }, capabilities: { maxSamples: 4 },
    getContext: () => ({ getContextAttributes: () => ({ antialias: true }) }),
    autoClear: true, shadowMap: { needsUpdate: false }, clippingPlanes: [], info: { autoReset: true, reset: vi.fn() },
    getRenderTarget: () => target, setRenderTarget: vi.fn((v: THREE.WebGLRenderTarget | null) => { target = v; }),
    getDrawingBufferSize: (v: THREE.Vector2) => v.set(640, 640), getClearColor: (v: THREE.Color) => v,
    getClearAlpha: () => 0, getViewport: (v: THREE.Vector4) => v, getScissor: (v: THREE.Vector4) => v,
    getScissorTest: () => false, setScissorTest: vi.fn(), setClearColor: vi.fn(), setViewport: vi.fn(), setScissor: vi.fn(),
  } as unknown as THREE.WebGLRenderer;
  const original = renderer.render;
  const settings = { enabled: true, size: 1, lights };
  const batching = new BatchedLighting(renderer, scene, () => settings);
  const render = () => { draws.length = 0; renderer.render(scene, camera); return draws; };
  return { scene, camera, mesh, lights, sun, renderer, batching, original, settings, render, fail: () => { fail = true; } };
}

it("packs sparse active pools into the minimum number of passes without dropping a light", () => {
  const slots = Array.from({ length: 64 }, (_, i) => {
    const light = i % 2 ? new THREE.PointLight() : new THREE.SpotLight();
    light.intensity = i % 3 ? 0 : 1;
    light.shadow.autoUpdate = false;
    return light;
  });
  const active = slots.filter(l => l.intensity);
  for (const limit of [1, 4, 6, 10, 12, 16, 26, 64]) {
    const groups = activeLightBatches(slots, limit);
    expect(groups.length).toBe(Math.ceil(active.length / limit));
    expect(groups.every(g => g.length <= limit && g.some(l => l.intensity))).toBe(true);
    const sent = groups.flat().filter(l => l.intensity);
    expect(sent.length).toBe(active.length);
    expect(new Set(sent)).toEqual(new Set(active));
  }
});

it("does no depth work for dormant shader slots and refreshes them on activation", () => {
  const { render, settings, lights, scene, batching } = harness();
  const spare = lights[0]!.clone();
  lights.push(spare);
  scene.add(spare);
  for (const l of lights) { l.shadow.autoUpdate = false; l.shadow.needsUpdate = true; }
  spare.intensity = 0;
  settings.size = 10;
  expect(render()).toMatchObject([{ lights: [0, 1, 2, 3], maps: [0, 1, 2] }]);
  expect(spare.shadow.needsUpdate).toBe(true);
  spare.intensity = 0.1;
  expect(render()).toMatchObject([{ lights: [0, 1, 2, 3], maps: [3] }]);
  batching.dispose();
});

it("keeps single-pass shadow slots asleep through unrelated refreshes", () => {
  const { render, settings, lights, renderer, batching } = harness();
  settings.enabled = false;
  renderer.shadowMap.enabled = true;
  for (const l of lights) { l.shadow.autoUpdate = false; l.shadow.needsUpdate = true; }
  lights[1]!.intensity = 0;
  expect(render()).toMatchObject([{ lights: [0, 1, 2], maps: [0, 2] }]);
  expect(lights[1]!.shadow.needsUpdate).toBe(true);
  lights[1]!.intensity = 1;
  expect(render()).toMatchObject([{ maps: [1] }]);
  batching.dispose();
});

it("keeps direct materials across floor visibility, clip and pass changes until the owner disposes", () => {
  const { scene, lights, mesh, batching } = harness();
  const state = new BatchState(m => directLightMaterial(m as THREE.MeshStandardMaterial), m => m.clone());
  const source = mesh.material;
  const stats = { litSurfaces: 0, unlitSurfaces: 0 };
  state.update(scene, lights, true);
  state.apply(lights, stats);
  const direct = mesh.material;
  const dispose = vi.spyOn(direct, "dispose");
  state.restore();
  mesh.visible = false;
  state.update(scene, lights, false);
  state.resetVisibility();
  mesh.visible = true;
  source.clippingPlanes![0]!.constant = 4;
  state.update(scene, lights, true);
  state.apply(lights, stats);
  expect(mesh.material).toBe(direct);
  expect(direct.clippingPlanes![0]!.constant).toBe(4);
  state.restore();
  expect(dispose).not.toHaveBeenCalled();
  source.dispose();
  expect(dispose).toHaveBeenCalledOnce();
  state.clear();
  expect(dispose).toHaveBeenCalledOnce();
  batching.dispose();
});

it("ignores geometry behind a cached spotlight but detects a caster entering or leaving its beam", () => {
  const { scene, mesh, batching } = harness();
  const state = new BatchState(m => m.clone(), m => m.clone());
  const spot = new THREE.SpotLight(0xffffff, 1, 8, Math.PI / 6);
  spot.position.y = 2;
  spot.castShadow = true;
  scene.add(spot, spot.target);
  mesh.position.y = 4;
  state.update(scene, [spot], false);
  spot.shadow.map = new THREE.WebGLRenderTarget(1, 1);
  spot.shadow.updateMatrices(spot);
  spot.shadow.needsUpdate = false;
  mesh.visible = false;
  state.update(scene, [spot], false);
  expect(spot.shadow.needsUpdate).toBe(false);
  mesh.visible = true;
  mesh.position.y = 0;
  state.update(scene, [spot], false);
  expect(spot.shadow.needsUpdate).toBe(true);
  spot.shadow.needsUpdate = false;
  mesh.position.y = 4;
  state.update(scene, [spot], false);
  expect(spot.shadow.needsUpdate).toBe(true);
  state.clear();
  spot.dispose();
  batching.dispose();
});

it("restores multi-sampling when a camera move ends even at constant resolution", () => {
  const { render, batching } = harness();
  expect(render()[0]?.samples).toBe(4);
  batching.moving = true;
  expect(render()[0]?.samples).toBe(0);
  batching.moving = false;
  expect(render()[0]?.samples).toBe(4);
  batching.dispose();
});

it("updates the world once across passes and defers offscreen groups until they are visible", () => {
  const { render, lights, scene, camera, batching } = harness();
  const update = vi.spyOn(scene, "updateMatrixWorld");
  lights[2]!.position.x = 100;
  lights[2]!.shadow.needsUpdate = true;
  expect(render()).toMatchObject([{ lights: [0] }, { lights: [1] }]);
  expect(update).toHaveBeenCalledOnce();
  expect(scene.matrixWorldAutoUpdate).toBe(true);
  expect(lights[2]!.shadow.needsUpdate).toBe(true);
  camera.position.x = 100;
  expect(render()).toMatchObject([{ lights: [0] }, { lights: [2], shadow: true }]);
  expect(lights[2]!.shadow.needsUpdate).toBe(false);
  batching.dispose();
});

it("bounds a spotlight by its beam including rim and interior extrema, even on an oblique axis", () => {
  const spot = new THREE.SpotLight(0xffcc88, 1, 4, Math.PI / 7);
  spot.position.set(1, 2, -10);
  spot.updateMatrixWorld();
  for (const axis of [new THREE.Vector3(0, -1, 0), new THREE.Vector3(-0.2, 0.1, -1).normalize(),
    new THREE.Vector3(1, 1, 1).normalize()]) {
    spot.target.position.copy(spot.position).add(axis);
    spot.target.updateMatrixWorld();
    const { box } = lightVolumes([spot])[0]!;
    const orientation = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), axis);
    expect(box.containsPoint(spot.position)).toBe(true);
    expect(box.containsPoint(spot.position.clone().addScaledVector(axis, -spot.distance))).toBe(false);
    for (let i = 0; i <= 8; i++) for (let j = 0; j < 32; j++) {
      const a = i * spot.angle / 8, phi = j * Math.PI / 16;
      const point = new THREE.Vector3(Math.sin(a) * Math.cos(phi), Math.sin(a) * Math.sin(phi), Math.cos(a))
        .applyQuaternion(orientation).multiplyScalar(spot.distance).add(spot.position);
      expect(box.containsPoint(point)).toBe(true);
    }
  }
});

it("takes the normal path for zero or one active group and keeps every slot on return", () => {
  const { render, renderer, lights, batching, original, settings } = harness();
  for (const l of lights) l.intensity = 0;
  expect(render()).toMatchObject([{ sun: true, lights: [] }]);
  lights[2]!.intensity = 1;
  expect(render()).toMatchObject([{ sun: true, lights: [2] }]);
  settings.size = 2;
  lights[0]!.intensity = 0.1;
  expect(render()).toMatchObject([{ sun: true, lights: [0, 2] }]);
  expect(renderer.setRenderTarget).not.toHaveBeenCalled();
  expect(lights.every(l => l.visible)).toBe(true);
  batching.dispose();
  expect(renderer.render).toBe(original);
});

it("caches only additional groups and invalidates their mutable inputs with no scene serialization", () => {
  const { render, lights, mesh, camera, batching } = harness();
  const material = mesh.material;
  expect(render()).toMatchObject([{ sun: true, lights: [0] }, { sun: false, lights: [1] }, { sun: false, lights: [2] }]);
  expect(mesh.material).toBe(material);
  const stringify = vi.spyOn(JSON, "stringify");
  const count = render().length, serializations = stringify.mock.calls.length;
  stringify.mockRestore();
  expect(count).toBe(1);
  expect(serializations).toBe(0);
  expect(batching.stats.reused).toBe(2);
  material.emissive.set(0xff4488);
  expect(render()).toHaveLength(1);
  material.userData.vhFinishRevision = 1;
  expect(render()).toHaveLength(3);
  expect(render()).toHaveLength(1);
  lights[1]!.color.g = 0.3;
  expect(render()).toMatchObject([{ sun: true }, { lights: [1], scissor: true, shadow: false }]);
  lights[2]!.shadow.mapSize.x *= 2;
  expect(render()).toMatchObject([{ sun: true }, { lights: [2] }]);
  material.color.r = 0.7;
  expect(render()).toHaveLength(3);
  material.clippingPlanes![0]!.constant = 2;
  expect(render().map(d => d.shadow)).toEqual([false, false, false]);
  camera.position.x += 1;
  expect(render()).toHaveLength(3);
  expect(render()).toHaveLength(1);
  batching.moving = true;
  expect(render()).toHaveLength(3);
  expect(render()).toHaveLength(3);
  batching.moving = false;
  expect(render()).toHaveLength(3);
  expect(render()).toHaveLength(1);
  batching.dispose();
});

it("refreshes depth after removing the last caster with every light off", () => {
  const { render, lights, mesh, batching } = harness();
  render();
  for (const l of lights) l.intensity = 0;
  render();
  mesh.visible = false;
  render();
  lights[1]!.intensity = 1;
  expect(render()).toMatchObject([{ lights: [1], shadow: true }]);
  batching.dispose();
});

it("refits only the light shadows near the old and new caster, retaining the shared sunlight pass", () => {
  const { render, mesh, batching } = harness();
  render();
  mesh.position.x = 4;
  expect(render().map(d => d.shadow)).toEqual([true, true, true]);
  mesh.position.x = 4.1;
  expect(render().map(d => d.shadow)).toEqual([true, false, true]);
  mesh.visible = false;
  expect(render().map(d => d.shadow)).toEqual([true, false, true]);
  expect(render()).toHaveLength(1);
  batching.dispose();
});

it("restores render state on failure, and bypasses compositing in XR and single-pass mode", () => {
  const { render, fail, settings, renderer, sun, lights, mesh, batching } = harness();
  const material = mesh.material;
  settings.enabled = false;
  expect(render()).toMatchObject([{ sun: true, lights: [0, 1, 2] }]);
  settings.enabled = true;
  renderer.xr.isPresenting = true;
  expect(render()).toHaveLength(1);
  renderer.xr.isPresenting = false;
  fail();
  expect(render).toThrow("driver failure");
  expect(renderer.getRenderTarget()).toBeNull();
  expect(renderer.autoClear && renderer.info.autoReset).toBe(true);
  expect(sun.visible && lights.every(l => l.visible)).toBe(true);
  expect(mesh.material).toBe(material);
  batching.dispose();
});

it("uses conservative screen bounds with a full-frame fallback across the near plane", () => {
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  const size = new THREE.Vector2(100, 100);
  const light = new THREE.PointLight(0xffffff, 1, 1);
  light.position.z = -10;
  light.updateMatrixWorld();
  const rect = lightRect([light], camera.projectionMatrix, size)!;
  expect(rect.x).toBeLessThan(42);
  expect(rect.z).toBeLessThan(30);
  light.position.z = -0.5;
  light.updateMatrixWorld();
  expect(lightRect([light], camera.projectionMatrix, size)).toBeNull();
  light.distance = 0;
  expect(lightRect([light], camera.projectionMatrix, size)).toBeNull();
});
