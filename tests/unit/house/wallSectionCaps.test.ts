import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { expect, it } from "vitest";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import { ClipGroups } from "@/house/scene/clipGroups";
import { resolveOwnership } from "@/house/scene/picker";
import { createSceneIndex, indexAsset } from "@/house/scene/SceneIndex";
import { wallSectionGeometry, WallSectionCaps } from "@/house/scene/wallSectionCaps";
import { FIXTURE_DIR, loadManifest } from "./glb";

function sectionFixture() {
  const manifest = loadManifest(FIXTURE_DIR);
  const frontId = "s-w-l-ab--r-l-a";
  const backId = "s-w-l-ab--r-l-b";
  const topId = "test-wall-top";
  const revealId = "s-o-l-door-reveal";
  const reveal = manifest.surfaces.find((surface) => surface.id === revealId)!;
  reveal.nodeRefs = [{ assetId: "fixture-upper", nodeName: revealId }];
  manifest.surfaces.push({
    id: topId,
    kind: "other",
    role: "wall-top",
    nodeRefs: [{ assetId: "fixture-lower", nodeName: topId }],
    elementId: "e-w-l-ab",
    defaultColor: "#ffffff",
  });
  const index = createSceneIndex(buildManifestIndex(manifest));
  const root = new THREE.Group();
  const front = new THREE.Mesh(new THREE.PlaneGeometry(5, 2.4));
  front.name = frontId;
  front.position.set(0, 1.2, -.1);
  const back = new THREE.Mesh(new THREE.PlaneGeometry(5, 2.4));
  back.name = backId;
  back.position.set(0, 1.2, .1);
  const top = new THREE.Mesh(new THREE.PlaneGeometry(5, .2).rotateX(-Math.PI / 2));
  top.name = topId;
  top.position.y = 2.4;
  root.add(front, back, top);
  root.updateMatrixWorld(true);
  const entry = indexAsset(index, "fixture-lower", root);
  const caps = new WallSectionCaps(index, new ClipGroups(["f-lower"]));
  const update = (surfaceId: string, height = .9) => caps.update(new Map([[surfaceId, height]]));
  const section = () => entry.meshes.find((mesh) => mesh.name === "vh-wall-section-e-w-l-ab")!;
  const hit = (x = 0) => {
    section().updateWorldMatrix(true, false);
    return new THREE.Raycaster(new THREE.Vector3(x, 6, 0), new THREE.Vector3(0, -1, 0))
      .intersectObject(section())[0];
  };
  return { index, root, caps, frontId, backId, revealId, update, section, hit };
}

it("reuses wall cap geometry across floor visibility and cut face changes while picking the active side", () => {
  const { index, root, caps, frontId, backId, update, section, hit } = sectionFixture();
  expect(update(frontId)).toBe(true);
  const geometry = section().geometry;
  expect(resolveOwnership(hit()!, index).surfaceId).toBe(frontId);

  root.visible = false;
  update(frontId);
  expect(index.pickables).not.toContain(section());
  root.visible = true;
  expect(update(backId)).toBe(true);
  expect(index.pickables).toContain(section());
  expect(section().geometry).toBe(geometry);
  expect(resolveOwnership(hit()!, index).surfaceId).toBe(backId);
  expect(update(backId)).toBe(false);

  expect(update(backId, 1.2)).toBe(true);
  expect(section().geometry).not.toBe(geometry);
  expect(hit()?.point.y).toBeCloseTo(1.2);
  caps.dispose();
});

it("rebuilds the cap when a later asset supplies its opening reveal", () => {
  const { index, caps, frontId, revealId, update, section, hit } = sectionFixture();
  update(frontId);
  const geometry = section().geometry;
  expect(hit()).toBeDefined();

  const jamb = new THREE.PlaneGeometry(.2, 2).rotateY(Math.PI / 2);
  const left = jamb.clone().translate(-.5, 1, 0);
  const right = jamb.clone().translate(.5, 1, 0);
  const reveal = new THREE.Mesh(mergeGeometries([left, right])!);
  reveal.name = revealId;
  const openings = new THREE.Group();
  openings.add(reveal);
  indexAsset(index, "fixture-upper", openings);

  expect(update(frontId)).toBe(true);
  expect(section().geometry).not.toBe(geometry);
  expect(hit()).toBeUndefined();
  expect(hit(.6)?.point.y).toBeCloseTo(.9);
  caps.dispose();
  jamb.dispose();
  left.dispose();
  right.dispose();
});

it("caps a diagonal wall around the opening but leaves the full walk-through clear", () => {
  const wall = new THREE.Group();
  wall.position.set(0, 3, 0);
  wall.rotation.y = Math.PI / 4;
  const topGeometry = new THREE.PlaneGeometry(5, .2).rotateX(-Math.PI / 2);
  const top = new THREE.Mesh(topGeometry);
  top.position.y = 2.4;
  wall.add(top);
  // Approximate door aperture as in the GLB: two jamb faces through the thickness.
  const jamb = new THREE.PlaneGeometry(.2, 1.9).rotateY(Math.PI / 2);
  const left = jamb.clone().translate(-.5, 1.15, 0);
  const right = jamb.clone().translate(.5, 1.15, 0);
  const reveal = new THREE.Mesh(mergeGeometries([left, right])!);
  wall.add(reveal);
  left.dispose();
  right.dispose();
  wall.updateWorldMatrix(true, true);
  const section = new THREE.Mesh(wallSectionGeometry(top, [reveal], 3.9));
  wall.add(section);
  wall.updateWorldMatrix(true, true);

  const hitsAt = (x: number, z = 0) => {
    const origin = wall.localToWorld(new THREE.Vector3(x, 3, z));
    return new THREE.Raycaster(origin, new THREE.Vector3(0, -1, 0)).intersectObject(section);
  };
  expect(hitsAt(-.54)[0]?.point.y).toBeCloseTo(3.9);
  expect(hitsAt(.54)[0]?.point.y).toBeCloseTo(3.9);
  expect(hitsAt(-.46)).toHaveLength(0);
  expect(hitsAt(.46)).toHaveLength(0);
  expect(hitsAt(0)).toHaveLength(0);
  expect(hitsAt(.54, .12)).toHaveLength(0);

  for (const height of [3.1, 5.2]) {
    section.geometry.dispose();
    section.geometry = wallSectionGeometry(top, [reveal], height);
    expect(hitsAt(0)[0]?.point.y).toBeCloseTo(height);
  }
  section.geometry.dispose();
  topGeometry.dispose();
  jamb.dispose();
  reveal.geometry.dispose();
});

it("uses real paired side faces when the legacy top is flagged invalid", () => {
  const corrupt = new THREE.Mesh(new THREE.PlaneGeometry(9, 9).rotateX(-Math.PI / 2));
  corrupt.userData.vhInvalidWallCap = true;
  corrupt.position.y = 4;
  const sides = [-.1, .1].flatMap(z => [-1.25, 1.25].map(x => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 2));
    mesh.position.set(x, 1, z);
    return mesh;
  }));
  const cap = new THREE.Mesh(wallSectionGeometry(corrupt, [], .9, sides));
  cap.updateMatrixWorld();
  const ray = new THREE.Vector3(0, -1, 0);
  const pick = (x: number, z = 0) => new THREE.Raycaster(new THREE.Vector3(x, 2, z), ray).intersectObject(cap);
  expect(pick(-.53)[0]?.point.y).toBeCloseTo(.9);
  expect(pick(.53)[0]?.point.y).toBeCloseTo(.9);
  expect(pick(0)).toHaveLength(0);
  expect(pick(.53, .2)).toHaveLength(0);
  cap.geometry.dispose();
  corrupt.geometry.dispose();
  for (const side of sides) side.geometry.dispose();
});
