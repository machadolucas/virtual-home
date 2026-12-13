import { Matrix4, type Camera, type Vector3 } from "three";
import { EquipmentOcclusion } from "./equipmentOcclusion";
import type { SceneIndex } from "./SceneIndex";
import type { ClipGroups } from "./clipGroups";

/** Labels and click targets share one visibility result per mount. Camera motion samples at 10 Hz;
 * a single trailing frame resolves the final pose, without creating an idle render loop. */
export class EquipmentOcclusionCache {
  private readonly tester = new EquipmentOcclusion();
  private readonly results = new Map<string, boolean>();
  private index: SceneIndex | null = null;
  private clip: ClipGroups | null = null;
  private revision = -1;
  private camera: Camera | null = null;
  private readonly world = new Matrix4();
  private readonly projection = new Matrix4();
  private sampledAt = -Infinity;
  private pending: ReturnType<typeof setTimeout> | null = null;
  queries = 0;
  batches = 0;

  beginFrame(index: SceneIndex, clip: ClipGroups | null, camera: Camera, revision: number, invalidate: () => void, now = performance.now()): void {
    camera.updateWorldMatrix(true, false);
    const sceneChanged = this.index !== index || this.clip !== clip || this.revision !== revision;
    const cameraChanged = this.camera !== camera || !this.world.equals(camera.matrixWorld) ||
      !this.projection.equals(camera.projectionMatrix);
    if (!sceneChanged && !cameraChanged) return;
    if (!sceneChanged && this.camera === camera && now - this.sampledAt < 100) {
      if (this.pending === null) this.pending = setTimeout(() => { this.pending = null; invalidate(); }, 100 - (now - this.sampledAt));
      return;
    }
    if (this.pending !== null) clearTimeout(this.pending);
    this.pending = null;
    if (sceneChanged) {
      this.index = index;
      this.clip = clip;
      this.revision = revision;
      this.tester.refreshBlockers(index, clip);
    }
    this.camera = camera;
    this.world.copy(camera.matrixWorld);
    this.projection.copy(camera.projectionMatrix);
    this.sampledAt = now;
    this.results.clear();
    this.tester.sampleCamera(camera);
    this.batches++;
  }

  isOccluded(world: Vector3): boolean {
    const key = `${world.x},${world.y},${world.z}`;
    const known = this.results.get(key);
    if (known !== undefined) return known;
    const hidden = this.tester.isOccluded(world);
    this.results.set(key, hidden);
    this.queries++;
    return hidden;
  }

  dispose(): void {
    if (this.pending !== null) clearTimeout(this.pending);
    this.pending = null;
    this.index = null;
    this.clip = null;
    this.camera = null;
    this.results.clear();
    this.revision = -1;
    this.sampledAt = -Infinity;
    this.tester.reset();
  }
}
