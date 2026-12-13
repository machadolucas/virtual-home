import * as THREE from "three";

/** Fit the site in light space, independent of the viewer, so that orbiting never changes depth
 * texels. The vertical allowance includes the topmost exploded group. */
export function fitSunShadow(sun: THREE.DirectionalLight, site: THREE.Box3, direction: THREE.Vector3,
  rise: number, enhanced: boolean) {
  const box = site.clone();
  if (enhanced) box.max.y += Math.max(0, rise);
  const centre = box.getCenter(new THREE.Vector3());
  const radius = Math.max(10, box.getSize(new THREE.Vector3()).length() * 0.65);
  sun.target.position.copy(centre);
  sun.position.copy(centre).addScaledVector(direction, radius * 2);
  const camera = sun.shadow.camera;
  camera.left = camera.bottom = -radius;
  camera.right = camera.top = radius;
  camera.near = 0.1;
  camera.far = radius * 4;
  if (enhanced) {
    camera.position.copy(sun.position);
    camera.lookAt(centre);
    camera.updateMatrixWorld();
    box.applyMatrix4(camera.matrixWorldInverse).expandByScalar(0.5);
    camera.left = box.min.x;
    camera.right = box.max.x;
    camera.bottom = box.min.y;
    camera.top = box.max.y;
    camera.near = Math.max(0.1, -box.max.z);
    camera.far = -box.min.z;
  }
  camera.updateProjectionMatrix();
}
