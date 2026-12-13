import * as THREE from "three";
import { BatchState, Changes, type LocalLight } from "./batchState";
import type { SceneIndex } from "./SceneIndex";
import { ShadowBatches } from "./shadowBatches";
import { lightVolumes, type LightVolume } from "./lightBounds";

interface CachedPass { target: THREE.WebGLRenderTarget; inputs: Changes }

/** Conservative finite-range test. Out-of-range surfaces remain depth/shadow occluders. */
export function lightReachesBox(light: LocalLight, box: THREE.Box3): boolean {
  return light.distance === 0 || box.distanceToPoint(light.getWorldPosition(new THREE.Vector3())) <= light.distance;
}

/** Stable spatial grouping; neither brightness nor the camera decides which lights are detailed. */
export function lightBatches(lights: readonly LocalLight[], size: number): LocalLight[][] {
  const ordered = [...lights].sort((a, b) => String(a.userData.vhRoom ?? "").localeCompare(String(b.userData.vhRoom ?? "")) ||
    a.position.x - b.position.x || a.position.z - b.position.z || a.uuid.localeCompare(b.uuid));
  const result: LocalLight[][] = [];
  for (let i = 0; i < ordered.length; i += Math.max(1, size)) result.push(ordered.slice(i, i + Math.max(1, size)));
  return result;
}

/** Pack only emitting sources. Three compiles a different shader for each point/spot
 * count, so fill whole groups of one kind first and keep spatial locality within each kind.
 * A short last group can borrow dormant slots to reuse a small set of shader widths. */
export function activeLightBatches(slots: readonly LocalLight[], limit: number): LocalLight[][] {
  const points: LocalLight[] = [], spots: LocalLight[] = [];
  const sparePoints: LocalLight[] = [], spareSpots: LocalLight[] = [];
  for (const light of slots) {
    const spot = light instanceof THREE.SpotLight;
    if (light.intensity > 0) (spot ? spots : points).push(light);
    else if (!light.shadow.autoUpdate) (spot ? spareSpots : sparePoints).push(light);
  }
  if (!points.length && !spots.length) return [];
  const groups: LocalLight[][] = [];
  const tail: LocalLight[] = [];
  for (const kind of [spots, points]) {
    if (kind.length < limit) { tail.push(...kind); continue; }
    for (const chunk of lightBatches(kind, limit)) {
      if (chunk.length === limit) groups.push(chunk);
      else tail.push(...chunk);
    }
  }
  if (tail.length > limit) groups.push(tail.splice(0, limit));
  if (tail.length) {
    const n = tail.filter(l => l instanceof THREE.SpotLight).length;
    const pointCount = tail.length - n;
    const pad = (count: number, spare: LocalLight[]) => {
      if (!count) return;
      const width = count <= 2 ? count : Math.ceil(count / 4) * 4;
      tail.push(...spare.slice(0, Math.min(limit - tail.length, width - count)));
    };
    pad(n, spareSpots);
    pad(pointCount, sparePoints);
    groups.push(tail);
  }
  return groups;
}

/** Same PBR direct-light calculation as the ordinary pass, without repeating ambient/emissive. */
export function directLightMaterial(source: THREE.MeshStandardMaterial): THREE.MeshStandardMaterial {
  const result = source.clone();
  // Clip groups adjust these planes in place while navigating. Keep their live
  // references so a cut-height change needn't recreate any direct materials.
  result.clippingPlanes = source.clippingPlanes;
  const originalCompile = source.onBeforeCompile;
  result.onBeforeCompile = (shader, renderer) => {
    originalCompile.call(source, shader, renderer);
    shader.fragmentShader = shader.fragmentShader.replace("#include <aomap_fragment>", `#include <aomap_fragment>
      reflectedLight.indirectDiffuse = vec3(0.0);
      reflectedLight.indirectSpecular = vec3(0.0);
      totalEmissiveRadiance = vec3(0.0);`);
    // Fog's colour belongs to the base pass; additional light only receives its attenuation.
    shader.fragmentShader = shader.fragmentShader.replace("#include <fog_fragment>", `
      #ifdef USE_FOG
        #ifdef FOG_EXP2
          float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
        #else
          float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
        #endif
        gl_FragColor.rgb *= 1.0 - fogFactor;
      #endif`);
  };
  result.customProgramCacheKey = () => `vh-direct-v1:${source.customProgramCacheKey()}`;
  return result;
}

function darkMaterial(source: THREE.Material): THREE.Material {
  if (source instanceof THREE.ShaderMaterial) {
    const result = source.clone();
    result.clippingPlanes = source.clippingPlanes;
    result.uniforms = source.uniforms;
    result.onBeforeCompile = (shader, renderer) => {
      source.onBeforeCompile(shader, renderer);
      shader.fragmentShader = shader.fragmentShader.replace(/void\s+main\s*\(\s*\)\s*\{/, "void vhUnlitMain() {") +
        "\nvoid main() { vhUnlitMain(); gl_FragColor.rgb = vec3(0.0); }";
    };
    result.customProgramCacheKey = () => `vh-dark-v1:${source.customProgramCacheKey()}`;
    return result;
  }
  // Retain texture alpha, clipping and sidedness, so an unlit foreground surface still occludes.
  const textured = source as THREE.MeshStandardMaterial;
  const result = new THREE.MeshBasicMaterial({ color: 0, map: textured.map ?? null,
    alphaMap: textured.alphaMap ?? null, alphaTest: source.alphaTest, opacity: source.opacity,
    transparent: source.transparent, side: source.side, depthTest: source.depthTest,
    depthWrite: source.depthWrite, blending: source.blending, vertexColors: false });
  result.clippingPlanes = source.clippingPlanes;
  result.clipIntersection = source.clipIntersection;
  result.clipShadows = source.clipShadows;
  result.polygonOffset = source.polygonOffset;
  result.polygonOffsetFactor = source.polygonOffsetFactor;
  result.polygonOffsetUnits = source.polygonOffsetUnits;
  result.visible = source.visible;
  // Tree height clipping is geometry visibility, including in an unlit accumulation pass.
  if (source.userData.vhTreeCutHeight) {
    result.onBeforeCompile = source.onBeforeCompile;
    result.customProgramCacheKey = source.customProgramCacheKey;
  }
  return result;
}

/** Bound a whole light group by the projection of its range boxes. Crossing the near
 * plane, unbounded lights and uncertain bounds always fall back to the full frame. */
export function lightRect(batch: readonly LocalLight[], viewProjection: THREE.Matrix4, size: THREE.Vector2) {
  return projectedRect(lightVolumes(batch), viewProjection, size);
}

/** null means the full frame. An empty projection is a distinct result so
 * groups outside the camera don't request a render, a colour cache or a blit. */
function projectedRect(volumes: LightVolume[], viewProjection: THREE.Matrix4, size: THREE.Vector2) {
  const corner = new THREE.Vector4();
  const frustum = new THREE.Frustum().setFromProjectionMatrix(viewProjection);
  let visible = false;
  let left = 1, right = -1, bottom = 1, top = -1;
  for (const { sphere, box } of volumes) {
    if (!Number.isFinite(sphere.radius)) return null;
    if (!frustum.intersectsBox(box)) continue;
    visible = true;
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z, 1)
        .applyMatrix4(viewProjection);
      if (corner.w <= 0 || corner.z <= -corner.w) return null;
      const x = corner.x / corner.w, y = corner.y / corner.w;
      left = Math.min(left, x); right = Math.max(right, x);
      bottom = Math.min(bottom, y); top = Math.max(top, y);
    }
  }
  if (!visible) return undefined;
  const x = Math.max(0, Math.floor((left + 1) * size.x / 2) - 2);
  const y = Math.max(0, Math.floor((bottom + 1) * size.y / 2) - 2);
  const width = Math.min(size.x, Math.ceil((right + 1) * size.x / 2) + 2) - x;
  const height = Math.min(size.y, Math.ceil((top + 1) * size.y / 2) + 2) - y;
  return width > 0 && height > 0 && width * height < size.x * size.y ? new THREE.Vector4(x, y, width, height) : null;
}

function changedPass(inputs: Changes, revision: number, camera: THREE.Camera, planes: THREE.Plane[], batch: LocalLight[]) {
  inputs.add(revision);
  inputs.array(camera.matrixWorld.elements); inputs.array(camera.projectionMatrix.elements);
  inputs.add(camera.layers.mask); inputs.planes(planes);
  for (const l of batch) {
    inputs.array(l.matrixWorld.elements); inputs.uniform(l.color);
    inputs.add(l.intensity); inputs.add(l.distance); inputs.add(l.decay); inputs.add(l.castShadow);
    inputs.add(l.shadow.radius); inputs.add(l.shadow.mapSize.x); inputs.add(l.shadow.bias); inputs.add(l.shadow.normalBias);
    if (l instanceof THREE.SpotLight) {
      inputs.add(l.angle); inputs.add(l.penumbra); inputs.array(l.target.matrixWorld.elements);
    }
  }
  return inputs.finish();
}

/** Linear-light passes at the current drawing buffer resolution. The memory cap evicts
 * cached contributions without changing the light budget. */
export class BatchedLighting {
  private readonly originalRender: THREE.WebGLRenderer["render"];
  private readonly originalBound: THREE.WebGLRenderer["render"];
  private readonly passes = new Map<string, CachedPass>();
  private readonly depth = new ShadowBatches();
  private readonly state = new BatchState(
    m => m instanceof THREE.MeshStandardMaterial ? directLightMaterial(m) : darkMaterial(m), darkMaterial,
  );
  moving = false;
  private readonly accumulation = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly scratch = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
  private readonly samples: number;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCamera = new THREE.Camera();
  private readonly copy = new THREE.ShaderMaterial({
    uniforms: { image: { value: null } }, depthTest: false, depthWrite: false,
    vertexShader: "varying vec2 vUv; void main(){vUv=uv;gl_Position=vec4(position.xy,0.,1.);}",
    fragmentShader: "uniform sampler2D image; varying vec2 vUv; void main(){gl_FragColor=texture2D(image,vUv);\n#include <colorspace_fragment>\n}",
  });
  private readonly quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.copy);
  private frameSize = "";
  private running = false;
  readonly stats = { rendered: 0, reused: 0, batches: 0, litSurfaces: 0, unlitSurfaces: 0 };

  constructor(private readonly renderer: THREE.WebGLRenderer, private readonly scene: THREE.Scene,
    private readonly settings: () => { enabled: boolean; size: number; lights: readonly LocalLight[]; index?: SceneIndex | null }) {
    this.samples = renderer.getContext().getContextAttributes()?.antialias ? Math.min(4, renderer.capabilities.maxSamples) : 0;
    this.originalRender = renderer.render;
    this.originalBound = renderer.render.bind(renderer);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);
    renderer.render = (scene, camera) => {
      if (this.running || scene !== this.scene) { this.originalBound(scene, camera); return; }
      const config = settings();
      if (renderer.xr?.isPresenting) {
        this.suspend();
        this.originalBound(scene, camera); return;
      }
      const batched = config.enabled && config.lights.length && renderer.extensions.has("EXT_color_buffer_float");
      if (!batched) {
        this.suspend();
        if (config.lights.some(l => l.visible && l.intensity && l.castShadow && l.shadow.needsUpdate))
          renderer.shadowMap.needsUpdate = true;
      }
      const index = renderer.shadowMap.enabled && renderer.shadowMap.type === THREE.PCFShadowMap ? config.index : null;
      if (!batched && !(renderer.shadowMap.enabled && renderer.shadowMap.needsUpdate)) {
        this.originalBound(scene, camera); return;
      }
      this.running = true;
      const auto = this.scene.matrixWorldAutoUpdate;
      try {
        // All passes share the same pose. Three would otherwise traverse the
        // entire hierarchy again for each submission, including hidden floors.
        if (auto) this.scene.updateMatrixWorld();
        this.scene.matrixWorldAutoUpdate = false;
        if (batched) this.render(camera, config, index);
        else {
          if (index) this.depth.prepare(this.scene, index, camera);
          const deferred = deferDormantShadows(config.lights);
          try { this.originalBound(scene, camera); }
          finally { for (const l of deferred) l.shadow.needsUpdate = true; }
        }
      } finally {
        this.depth.restore();
        this.scene.matrixWorldAutoUpdate = auto;
        this.running = false;
      }
    };
  }

  private render(camera: THREE.Camera, config: ReturnType<BatchedLighting["settings"]>, index?: SceneIndex | null): void {
    const gl = this.renderer;
    const slots = config.lights.filter(l => l.visible);
    const batches = activeLightBatches(slots, Math.max(1, config.size));
    const base = batches.shift() ?? [];
    this.stats.batches = base.length ? batches.length + 1 : 0;
    if (!base.length) {
      // We won't observe any removals while every source is off. Old depth must be
      // refreshed when a dormant source becomes visible again.
      if (this.state.lights.length) for (const l of slots) l.shadow.needsUpdate = true;
      this.state.resetVisibility();
    } else {
      const shadows = this.state.update(this.scene, slots, batches.length > 0);
      if (shadows || base.some(l => l.intensity && l.castShadow && l.shadow.needsUpdate)) gl.shadowMap.needsUpdate = true;
    }
    if (index && (gl.shadowMap.needsUpdate || batches.some(batch =>
      batch.some(l => l.intensity && l.castShadow && l.shadow.needsUpdate)))) {
      this.depth.prepare(this.scene, index, camera);
    }
    const deferred = deferDormantShadows(slots);
    const selected = new Set(base);
    for (const l of slots) l.visible = selected.has(l);
    try {
      // The first active group fits in the normal daylight pass. If it is the only one,
      // avoid allocating, clearing and resolving any offscreen targets.
      if (!batches.length) {
        this.releaseTargets();
        this.originalBound(this.scene, camera);
        if (base.length) this.stats.rendered++;
      } else {
        this.combine(camera, batches);
      }
    } finally {
      for (const l of deferred) l.shadow.needsUpdate = true;
      for (const l of slots) l.visible = true;
    }
  }

  private combine(camera: THREE.Camera, batches: LocalLight[][]) {
    const gl = this.renderer;
    const output = gl.getRenderTarget();
    const size = output ? new THREE.Vector2(output.width, output.height) : gl.getDrawingBufferSize(new THREE.Vector2());
    const samples = this.moving ? 0 : this.samples;
    const key = `${size.x}:${size.y}:${samples}`;
    if (this.frameSize !== key) {
      this.releasePasses();
      this.accumulation.setSize(size.x, size.y);
      // setSize releases the old target on resize. A samples-only change needs
      // the same release when the drawing buffer dimensions stay constant.
      if (this.scratch.samples !== samples && this.scratch.width === size.x && this.scratch.height === size.y)
        this.scratch.dispose();
      this.scratch.setSize(size.x, size.y);
      this.scratch.samples = samples;
      this.frameSize = key;
    }
    const previous = { autoClear: gl.autoClear, color: gl.getClearColor(new THREE.Color()), alpha: gl.getClearAlpha(),
      viewport: gl.getViewport(new THREE.Vector4()), scissor: gl.getScissor(new THREE.Vector4()), scissorTest: gl.getScissorTest(),
      background: this.scene.background, environment: this.scene.environment, autoReset: gl.info.autoReset };
    camera.updateMatrixWorld();
    const viewProjection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const { lights, cores } = this.state;
    // Do not write full-frame colour caches while the next camera pose will invalidate them.
    const cacheCount = this.moving ? 0 : Math.floor(96 * 1024 * 1024 / Math.max(1, size.x * size.y * 8));
    const ids = batches.slice(0, cacheCount).map(batch => batch.map(l => l.uuid).join(":"));
    for (const [id, pass] of this.passes) if (!ids.includes(id)) {
      pass.target.dispose(); this.passes.delete(id);
    }
    const restoreViewport = () => {
      gl.setRenderTarget(output);
      gl.setViewport(previous.viewport); gl.setScissor(previous.scissor); gl.setScissorTest(previous.scissorTest);
    };
    try {
      gl.info.autoReset = false;
      if (previous.autoReset) gl.info.reset();
      gl.autoClear = true;
      gl.setScissorTest(false);
      this.scratch.scissorTest = this.accumulation.scissorTest = false;
      gl.setRenderTarget(this.scratch);
      this.originalBound(this.scene, camera);
      this.stats.rendered++;
      gl.setRenderTarget(this.accumulation);
      gl.autoClear = false; // The quad overwrites every pixel in the target.
      this.blit(this.scratch);
      this.scene.background = null;
      this.scene.environment = null;
      gl.setClearColor(0, 0);
      for (const l of lights) l.visible = false;
      if (cores) cores.visible = false;
      for (const [i, batch] of batches.entries()) {
        const volumes = lightVolumes(batch);
        const rect = projectedRect(volumes, viewProjection, size);
        if (rect === undefined) continue;
        const id = ids[i];
        let cached = id ? this.passes.get(id) : undefined;
        if (id && !cached) {
          cached = { target: new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, depthBuffer: false }), inputs: new Changes() };
          this.passes.set(id, cached);
        }
        const dirtyShadow = batch.some(light => light.castShadow && light.shadow.needsUpdate);
        if (!cached || changedPass(cached.inputs, this.state.revision, camera, gl.clippingPlanes, batch) || dirtyShadow) {
          for (const light of batch) light.visible = true;
          this.state.apply(batch, this.stats, volumes);
          gl.shadowMap.needsUpdate = dirtyShadow;
          // Never scissor shadow-map construction. Only the local-light colour pass is bounded.
          this.scratch.scissorTest = !!rect && !dirtyShadow;
          if (rect) this.scratch.scissor.copy(rect);
          gl.setRenderTarget(this.scratch);
          gl.autoClear = true;
          this.originalBound(this.scene, camera);
          this.stats.rendered++;
          if (cached) {
            cached.target.scissorTest = !!rect;
            if (rect) cached.target.scissor.copy(rect);
            gl.setRenderTarget(cached.target);
            gl.autoClear = false;
            this.blit(this.scratch);
          }
          for (const light of batch) light.visible = false;
        } else this.stats.reused++;
        // The same rectangle is mandatory on reuse: scratch pixels outside it can be stale.
        this.accumulation.scissorTest = !!rect;
        if (rect) this.accumulation.scissor.copy(rect);
        gl.setRenderTarget(this.accumulation);
        gl.autoClear = false;
        this.blit(cached?.target ?? this.scratch, true);
      }
      restoreViewport();
      gl.autoClear = true;
      this.blit(this.accumulation);
    } catch (error) {
      this.releasePasses();
      throw error;
    } finally {
      this.state.restore();
      for (const l of lights) l.visible = true;
      if (cores) cores.visible = true;
      this.scene.background = previous.background;
      this.scene.environment = previous.environment;
      gl.setClearColor(previous.color, previous.alpha);
      restoreViewport();
      gl.autoClear = previous.autoClear; gl.info.autoReset = previous.autoReset;
    }
  }

  private blit(source: THREE.WebGLRenderTarget, add = false) {
    this.copy.uniforms.image!.value = source.texture;
    this.copy.blending = add ? THREE.CustomBlending : THREE.NoBlending;
    if (add) {
      this.copy.blendSrc = this.copy.blendDst = THREE.OneFactor;
      this.copy.blendSrcAlpha = THREE.ZeroFactor;
      this.copy.blendDstAlpha = THREE.OneFactor;
    }
    this.originalBound(this.quadScene, this.quadCamera);
  }

  private suspend() {
    this.state.clear();
    this.releaseTargets();
  }

  private releaseTargets() {
    if (!this.frameSize) return;
    this.releasePasses();
    this.accumulation.dispose(); this.scratch.dispose(); this.frameSize = "";
    this.copy.uniforms.image!.value = null;
  }

  private releasePasses() {
    for (const pass of this.passes.values()) pass.target.dispose();
    this.passes.clear();
  }

  dispose(): void {
    this.renderer.render = this.originalRender;
    this.depth.dispose();
    this.suspend();
    this.copy.dispose(); this.quad.geometry.dispose();
  }
}

// Three renders even a zero-intensity cube shadow (six views). Keep the dirty
// flag across the draw until that lamp actually emits again.
function deferDormantShadows(lights: readonly LocalLight[]) {
  const deferred = lights.filter(l => !l.intensity && l.shadow.needsUpdate);
  for (const l of deferred) l.shadow.needsUpdate = false;
  return deferred;
}
