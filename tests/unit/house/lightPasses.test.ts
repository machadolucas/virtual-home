import * as THREE from "three";
import { expect, it, vi } from "vitest";
import { BatchedLighting, lightRect } from "@/house/scene/batchedLighting";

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
  const draws: { lights: number[]; sun: boolean; scissor: boolean; shadow: boolean }[] = [];
  let target: THREE.WebGLRenderTarget | null = null;
  let fail = false;
  const renderer = {
    render(s: THREE.Scene) {
      if (s !== scene) return;
      draws.push({ lights: lights.flatMap((l, i) => l.visible ? [i] : []), sun: sun.visible,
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
