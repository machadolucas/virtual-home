/** Package assets own their GLTF resources. R3F owns the renderer and context. */
import * as THREE from "three";
import type { SceneIndex } from "./SceneIndex";

export interface DisposeReport {
  geometries: number;
  materials: number;
  assets: number;
}

export interface SceneResources {
  geometries: Set<THREE.BufferGeometry>;
  materials: Set<THREE.Material>;
  instances: Set<THREE.InstancedMesh>;
}

/** Each GLTF scene can share geometries, materials and image sources with the default scene. */
export function collectSceneResources(
  roots: readonly THREE.Object3D[],
  visit?: (object: THREE.Object3D, root: THREE.Object3D) => void,
): SceneResources {
  const resources: SceneResources = {
    geometries: new Set(), materials: new Set(), instances: new Set(),
  };
  for (const root of new Set(roots)) {
    root.traverse((object) => {
      visit?.(object, root);
      const drawable = object as THREE.Mesh;
      if (drawable.geometry) resources.geometries.add(drawable.geometry);
      const material = drawable.material;
      if (Array.isArray(material)) {
        for (const member of material) resources.materials.add(member);
      } else if (material) {
        resources.materials.add(material);
      }
      if ((object as THREE.InstancedMesh).isInstancedMesh)
        resources.instances.add(object as THREE.InstancedMesh);
    });
  }
  return resources;
}

function disposeResources(resources: SceneResources, ownsTextures: boolean) {
  const textures = new Set<THREE.Texture>();
  for (const geometry of resources.geometries) geometry.dispose();
  for (const material of resources.materials) {
    if (ownsTextures) {
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture) textures.add(value);
      }
    }
    material.dispose();
  }
  for (const mesh of resources.instances) mesh.dispose();

  const bitmaps = new Set<ImageBitmap>();
  for (const texture of textures) {
    const image: unknown = texture.source.data;
    if (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap) bitmaps.add(image);
    texture.dispose();
  }
  for (const bitmap of bitmaps) bitmap.close();

  return { geometries: resources.geometries.size, materials: resources.materials.size };
}

/** Dispose a parsed package asset that never entered the viewer. */
export function disposeAssetRoots(roots: readonly THREE.Object3D[]): void {
  for (const root of new Set(roots)) root.removeFromParent();
  disposeResources(collectSceneResources(roots), true);
}

export function disposeViewer(index: SceneIndex, scene: THREE.Scene | null): DisposeReport {
  const assets = index.assets.size;
  const resources = collectSceneResources([]);
  for (const entry of index.assets.values()) {
    entry.root.removeFromParent();
    scene?.remove(entry.root);
    // Keep ownership with the package even if XR has temporarily swapped in its own material.
    for (const geometry of entry.disposables.geometries) resources.geometries.add(geometry);
    for (const material of entry.disposables.materials) resources.materials.add(material);
    for (const mesh of entry.disposables.instances) resources.instances.add(mesh);
    entry.nodes.clear();
    entry.meshes.length = 0;
  }
  const disposed = disposeResources(resources, true);

  const groups = [...index.overlay.floorGroups.values()];
  for (const group of groups) group.removeFromParent();
  const overlay = disposeResources(collectSceneResources(groups), false);
  index.overlay.root.removeFromParent();
  scene?.remove(index.overlay.root);
  index.overlay.floorGroups.clear();

  index.assets.clear();
  index.placementBodies.clear();
  index.surfaceNode.clear();
  index.surfaceMesh.clear();
  index.elementGroups.clear();
  index.floorNodes.clear();
  index.buildingNodes.clear();
  index.originalColor.clear();
  index.clipGroupOf.clear();
  index.pickables.length = 0;

  return {
    geometries: disposed.geometries + overlay.geometries,
    materials: disposed.materials + overlay.materials,
    assets,
  };
}
