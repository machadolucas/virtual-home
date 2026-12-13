import { Matrix4, type Camera, type Vector3 } from "three";
import type { ExplodeGroup } from "../model/types";
import { isVisibleUp } from "./applyVisibility";
import type { SceneIndex } from "./SceneIndex";

/** CSS-pixel projections share one view/projection matrix per overlay and camera pose. */
export class OverlayProjection {
  private camera: Camera | null = null;
  private world = new Matrix4();
  private projection = new Matrix4();
  private viewProjection = new Matrix4();
  private width = 0;
  private height = 0;
  private visibleGroups = new Map<ExplodeGroup, boolean>();
  x = 0;
  y = 0;
  depth = 0;

  update(camera: Camera, width: number, height: number): boolean {
    camera.updateWorldMatrix(true, false);
    this.visibleGroups.clear();
    const cameraChanged = this.camera !== camera || !this.world.equals(camera.matrixWorld) ||
      !this.projection.equals(camera.projectionMatrix);
    const sizeChanged = width !== this.width || height !== this.height;
    if (cameraChanged) {
      this.camera = camera;
      this.world.copy(camera.matrixWorld);
      this.projection.copy(camera.projectionMatrix);
      this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    }
    this.width = width;
    this.height = height;
    return cameraChanged || sizeChanged;
  }

  groupVisible(index: SceneIndex | null, group: ExplodeGroup): boolean {
    const known = this.visibleGroups.get(group);
    if (known !== undefined) return known;
    const nodes = index?.floorNodes.get(group);
    const visible = !index?.hiddenGroups.has(group) && (!nodes?.length || nodes.some(isVisibleUp));
    this.visibleGroups.set(group, visible);
    return visible;
  }

  project(point: Vector3, padding: number): boolean {
    if (this.width <= 0 || this.height <= 0) return false;
    const { x, y, z } = point;
    const m = this.viewProjection.elements;
    const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
    if (w <= 0) return false;
    const depth = (m[2]! * x + m[6]! * y + m[10]! * z + m[14]!) / w;
    if (!(depth >= -1 && depth <= 1)) return false;
    const left = ((m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / w * 0.5 + 0.5) * this.width;
    const top = ((m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / w * -0.5 + 0.5) * this.height;
    if (!(left >= -padding && left <= this.width + padding && top >= -padding && top <= this.height + padding)) return false;
    this.x = left;
    this.y = top;
    this.depth = depth;
    return true;
  }
}

export class OverlayNode<T extends HTMLElement> {
  private x = NaN;
  private y = NaN;

  constructor(readonly el: T) {}

  place(x: number, y: number): void {
    x = Math.round(x);
    y = Math.round(y);
    if (x !== this.x || y !== this.y) {
      this.x = x;
      this.y = y;
      this.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }
    if (this.el.hidden) this.el.hidden = false;
  }

  hide(): void {
    if (!this.el.hidden) this.el.hidden = true;
  }
}
