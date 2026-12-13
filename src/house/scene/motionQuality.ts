import * as THREE from "three";

/** Observe actual pose changes, including orthographic zoom and camera transitions. A single
 * trailing redraw restores full detail even for a snapped movement with no controls "rest". */
export class MotionQuality {
  private camera?: THREE.Camera;
  private position = new THREE.Vector3();
  private rotation = new THREE.Quaternion();
  private projection = new THREE.Matrix4();
  private timer?: ReturnType<typeof setTimeout>;
  private moving = false;

  constructor(private readonly apply: (moving: boolean) => void) {}

  sample(camera: THREE.Camera) {
    const same = camera === this.camera;
    if (same && this.position.equals(camera.position) && this.rotation.equals(camera.quaternion) &&
        this.projection.equals(camera.projectionMatrix)) return;
    this.camera = camera;
    this.position.copy(camera.position);
    this.rotation.copy(camera.quaternion);
    this.projection.copy(camera.projectionMatrix);
    if (!same) return;
    if (!this.moving) {
      this.moving = true;
      this.apply(true);
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.restore(), 180);
  }

  restore() {
    clearTimeout(this.timer);
    if (!this.moving) return;
    this.moving = false;
    this.apply(false);
  }
}
