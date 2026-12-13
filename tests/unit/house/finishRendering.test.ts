import * as THREE from "three";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { defaultFinish, FINISH_KINDS, type SurfaceFinish } from "@/house/model/surfaceFinish";
import { directLightMaterial } from "@/house/scene/batchedLighting";
import { hasSurfaceFinish, patternTransform, SurfaceFinishes } from "@/house/scene/surfaceFinishes";
import { fitSunShadow } from "@/house/scene/sunShadow";
import { MotionQuality } from "@/house/scene/motionQuality";
import { FIXTURE_DIR } from "./glb";
import { buildScene } from "./sceneFromGlb";

function shaderOf(m: THREE.Material) {
  const shader = { ...THREE.ShaderLib.standard, uniforms: {} } as THREE.WebGLProgramParametersWithUniforms;
  m.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  return shader;
}

describe("packed surface detail", () => {
  it("packs one mipmapped data texture per pattern within 16 MiB, with matte tile and variable pine grain", async () => {
    let bytes = 0;
    for (const kind of FINISH_KINDS) {
      if (kind === "plain") continue;
      const map = sharp(`public/finishes/${kind}.png`);
      const { width, height, channels } = await map.metadata();
      expect(channels).toBe(4);
      bytes += width * height * 4 * (4 / 3);
      if (kind === "tile" || kind === "pine") {
        const { channels: c } = await map.stats();
        if (kind === "tile") expect(c[1]!.min / 255).toBeGreaterThan(0.85);
        expect(c[0]!.stdev).toBeGreaterThan(4);
        for (const slope of c.slice(2)) expect(slope.mean).toBeCloseTo(127.5, 0);
      }
      expect((await sharp(`public/finishes/${kind}-swatch.png`).metadata()).width).toBeLessThanOrEqual(192);
    }
    expect(bytes).toBeLessThan(16 * 1024 * 1024);
  });

  it("keeps the standard tile's face, roughness and relief with dark grout at both sides of each seam", async () => {
    const tile = await sharp("public/finishes/tile.png").raw().toBuffer({ resolveWithObject: true });
    const dark = await sharp("public/finishes/tile-dark-grout.png").raw().toBuffer({ resolveWithObject: true });
    expect(dark.info).toEqual(tile.info);
    expect(dark.data.every((byte, i) => i % 4 === 0 || byte === tile.data[i])).toBe(true);

    const brightnessOffset = (x: number, y: number) => (y * dark.info.width + x) * 4;
    const face = brightnessOffset(64, 64);
    expect(dark.data[face]).toBe(tile.data[face]);

    const srgb = (x: number, y: number) => {
      const linear = 2 * dark.data[brightnessOffset(x, y)]! / 255;
      return new THREE.Color().setRGB(linear, linear, linear).getHex(THREE.SRGBColorSpace) & 0xff;
    };
    for (const edge of [0, 127, 128, 255, 256, 383, 384, 511]) {
      for (const grey of [srgb(edge, 64), srgb(64, edge)]) {
        expect(grey).toBeGreaterThanOrEqual(0x50);
        expect(grey).toBeLessThanOrEqual(0x63);
      }
    }
  });

  it("interprets dimensions as metres per board or tile before rotating the pattern", () => {
    const pine = defaultFinish("pine");
    const a = patternTransform(pine);
    expect(a.x * pine.widthM).toBeCloseTo(1 / 2);
    expect(a.w * pine.heightM).toBeCloseTo(1 / 18);
    const tile = patternTransform({ kind: "tile", widthM: 0.3, heightM: 0.6, rotationDeg: 90 });
    expect(tile.x).toBeCloseTo(0);
    expect(tile.y * 0.3).toBeCloseTo(0.25);
    expect(tile.z * 0.6).toBeCloseTo(-0.25);
    expect(patternTransform(defaultFinish("tile-dark-grout"))).toEqual(patternTransform(defaultFinish("tile")));
  });

  it("shares the map but isolates uniforms, tint and disposal across base, direct and classic passes", () => {
    const { index } = buildScene(FIXTURE_DIR);
    const [id, other] = [...index.surfaceMesh.keys()];
    const a = index.surfaceMesh.get(id!)!, b = index.surfaceMesh.get(other!)!;
    const m = a.material as THREE.MeshStandardMaterial;
    const second = b.material as THREE.MeshStandardMaterial;
    const original = m.onBeforeCompile, tint = m.color.clone(), geometry = a.geometry;
    const state = { finishes: { [id!]: defaultFinish("pine"), [other!]: defaultFinish("pine") } as Record<string, SurfaceFinish>,
      enhancedRendering: true, performanceMode: false, immersiveMode: null, immersiveLowDetail: false };
    const textures = new Map<string, THREE.Texture>();
    const finishes = new SurfaceFinishes(() => state, vi.fn(), 16, (kind, ready) => {
      expect(textures.has(kind)).toBe(false);
      const t = new THREE.Texture();
      textures.set(kind, t); ready(t);
    });
    for (const entry of index.assets.values()) finishes.add(index, entry);
    const map = textures.get("pine")!;
    expect(map).toMatchObject({ anisotropy: 8, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping, flipY: false });
    expect(hasSurfaceFinish(m)).toBe(true);
    const first = shaderOf(m);
    const direct = directLightMaterial(m);
    const extra = shaderOf(direct);
    expect(first.fragmentShader.match(/texture2D\(vhFinishMap/g)).toHaveLength(1);
    expect(first.vertexShader).toContain("vhPhysical * vec4(position");
    expect(first.fragmentShader).toContain("reflectedLight.indirectDiffuse *=");
    expect(extra.fragmentShader).toContain("reflectedLight.indirectDiffuse = vec3(0.0)");
    expect(extra.uniforms.vhFinishMap!.value).toBe(map);
    expect(shaderOf(second).uniforms.vhFinishMap!.value).toBe(map);
    const otherPattern = shaderOf(second).uniforms.vhPattern!.value.clone();
    const transform = first.uniforms.vhPhysical!.value.clone();
    a.position.y += 6;
    a.updateMatrixWorld();
    state.finishes[id!] = { ...defaultFinish("tile-dark-grout"), rotationDeg: 90 };
    finishes.sync();
    expect(first.uniforms.vhPhysical!.value.equals(transform)).toBe(true);
    expect(first.uniforms.vhFinishMap!.value).toBe(textures.get("tile-dark-grout"));
    expect(shaderOf(second).uniforms.vhPattern!.value.equals(otherPattern)).toBe(true);
    expect(m.color.equals(tint)).toBe(true);
    expect(a.geometry).toBe(geometry);
    finishes.setMoving(true);
    expect(first.uniforms.vhRelief!.value).toBe(0);
    finishes.setMoving(false);
    expect(first.uniforms.vhRelief!.value).toBe(1);
    finishes.sync(true);
    expect(first.uniforms.vhRelief!.value).toBe(0);
    state.enhancedRendering = false;
    finishes.sync();
    expect(m.onBeforeCompile).toBe(original);
    expect(hasSurfaceFinish(m)).toBe(false);
    const dispose = vi.spyOn(map, "dispose");
    finishes.dispose();
    direct.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("uses the final program from first paint, swaps the shared texel and falls back on decode failure", () => {
    const { index } = buildScene(FIXTURE_DIR);
    const [id, other] = [...index.surfaceMesh.keys()];
    const pine = index.surfaceMesh.get(id!)!.material as THREE.MeshStandardMaterial;
    const tile = index.surfaceMesh.get(other!)!.material as THREE.MeshStandardMaterial;
    const original = tile.onBeforeCompile;
    const state = { finishes: { [id!]: defaultFinish("pine"), [other!]: defaultFinish("tile") },
      enhancedRendering: true, performanceMode: false, immersiveMode: null, immersiveLowDetail: false };
    const requests = new Map<string, { ready: (map: THREE.Texture) => void; failed: () => void }>();
    const redraw = vi.fn();
    const finishes = new SurfaceFinishes(() => state, redraw, 4, (kind, ready, failed) => requests.set(kind, { ready, failed }));
    for (const entry of index.assets.values()) finishes.add(index, entry);
    const direct = directLightMaterial(pine);
    const uniform = shaderOf(direct).uniforms.vhFinishMap!;
    expect(uniform.value).toBe(shaderOf(tile).uniforms.vhFinishMap!.value);
    const dispose = vi.spyOn(uniform.value as THREE.Texture, "dispose");
    const version = pine.version;
    const texture = new THREE.Texture();
    requests.get("pine")!.ready(texture);
    expect(uniform.value).toBe(texture);
    expect(pine.version).toBe(version);
    expect(redraw).toHaveBeenCalledOnce();
    requests.get("tile")!.failed();
    expect(tile.onBeforeCompile).toBe(original);
    expect(hasSurfaceFinish(tile)).toBe(false);
    finishes.dispose();
    direct.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("ignores late loads and keeps authored maps when no finish override exists", () => {
    const { index } = buildScene(FIXTURE_DIR);
    const state = { finishes: {}, enhancedRendering: true, performanceMode: false, immersiveMode: null, immersiveLowDetail: false };
    const ready: ((map: THREE.Texture) => void)[] = [];
    const redraw = vi.fn();
    const finishes = new SurfaceFinishes(() => state, redraw, 4, (_, done) => ready.push(done));
    const mesh = [...index.surfaceMesh.values()][0]!;
    const original = mesh.material as THREE.MeshStandardMaterial;
    original.map = new THREE.Texture();
    for (const entry of index.assets.values()) finishes.add(index, entry);
    expect(ready.length).toBeGreaterThan(0);
    expect(hasSurfaceFinish(original)).toBe(false);
    finishes.dispose();
    const map = new THREE.Texture();
    const dispose = vi.spyOn(map, "dispose");
    ready[0]!(map);
    expect(dispose).toHaveBeenCalledOnce();
    expect(redraw).not.toHaveBeenCalled();
  });
});

it("restores sharpness once after actual camera movement or immediately on capture", () => {
  vi.useFakeTimers();
  try {
    const apply = vi.fn();
    const motion = new MotionQuality(apply);
    const camera = new THREE.OrthographicCamera();
    motion.sample(camera);
    motion.sample(camera);
    expect(apply).not.toHaveBeenCalled();
    camera.zoom = 2;
    camera.updateProjectionMatrix();
    motion.sample(camera);
    vi.advanceTimersByTime(160);
    camera.position.x += 1;
    motion.sample(camera);
    vi.advanceTimersByTime(179);
    expect(apply.mock.calls).toEqual([[true]]);
    motion.sample(camera);
    vi.advanceTimersByTime(1);
    expect(apply.mock.calls).toEqual([[true], [false]]);
    camera.rotateY(0.2);
    motion.sample(camera);
    motion.restore();
    expect(apply.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("tightens the daylight frustum without losing an exploded site corner", () => {
  const site = new THREE.Box3(new THREE.Vector3(-10, -2, -15), new THREE.Vector3(12, 9, 15));
  const sun = new THREE.DirectionalLight();
  const direction = new THREE.Vector3(1, 2, -1).normalize();
  fitSunShadow(sun, site, direction, 0, false);
  const c = sun.shadow.camera;
  const classic = (c.right - c.left) * (c.top - c.bottom);
  fitSunShadow(sun, site, direction, 0, true);
  expect((c.right - c.left) * (c.top - c.bottom)).toBeLessThan(classic);
  fitSunShadow(sun, site, direction, 12, true);
  for (const x of [-10, 12]) for (const y of [-2, 21]) for (const z of [-15, 15])
    expect(new THREE.Vector3(x, y, z).project(c).toArray().every(n => Math.abs(n) < 1)).toBe(true);
  expect(site.max.y).toBe(9);
});
