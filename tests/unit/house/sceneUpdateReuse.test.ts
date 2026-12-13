import * as THREE from "three";
import { expect, it } from "vitest";
import type { Placement, Route } from "@/house/model/types";
import { ClipGroups } from "@/house/scene/clipGroups";
import { Highlighter } from "@/house/scene/highlight";
import { MarkerLayer } from "@/house/scene/markers";
import { getViewerPalette, resetViewerPalette, setViewerPalette } from "@/house/scene/palette";
import { RouteLayer } from "@/house/scene/routes";
import { FIXTURE_DIR } from "./glb";
import { buildScene } from "./sceneFromGlb";

const placement = (id: string, x: number): Placement => ({
  id, modelId: "fixture-house", equipmentId: id, name: id, position: [x, 0.3, 0],
  rotationYDeg: 0, mount: { kind: "floor", height: 0.3 }, floorId: "f-lower",
  roomId: null, surfaceId: null, locationNote: "", photoId: null,
  entityId: null, symbol: "lamp_post", category: null,
});

it("updates changed marker slots and keeps semantic IDs aligned after moving or dropping instances", () => {
  const { index, clip } = buildScene(FIXTURE_DIR);
  const layer = new MarkerLayer(index, clip);
  const first = placement("first", 1);
  const second = placement("second", 2);
  const set = (placements: Placement[]) =>
    layer.set(placements, () => "live", (p) => p.floorId, () => "lamp_post");
  try {
    expect(set([first, second])).toBe(true);
    const mesh = layer.meshes[0]!;
    const colors = mesh.instanceColor!;
    mesh.instanceMatrix.clearUpdateRanges();
    colors.clearUpdateRanges();
    mesh.computeBoundingSphere();
    const bounds = mesh.boundingSphere;
    const matrixVersion = mesh.instanceMatrix.version;
    const colorVersion = colors.version;

    expect(set([first, second])).toBe(false);
    expect(set([first, { ...second, name: "Renamed" }])).toBe(false);
    expect(mesh.instanceMatrix.version).toBe(matrixVersion);
    expect(colors.version).toBe(colorVersion);
    expect(mesh.boundingSphere).toBe(bounds);
    expect(layer.setStateColor("second", "critical")).toBe(true);
    expect(layer.setStateColor("second", "critical")).toBe(false);
    expect(colors.updateRanges).toEqual([{ start: 3, count: 3 }]);
    expect(mesh.instanceMatrix.version).toBe(matrixVersion);
    expect(mesh.boundingSphere).toBe(bounds);

    const moved: Placement = { ...second, position: [8, 0.3, 0] };
    expect(set([first, moved])).toBe(true);
    expect(mesh.instanceMatrix.updateRanges).toEqual([{ start: 16, count: 16 }]);
    expect(mesh.boundingSphere).toBeNull();
    const matrix = new THREE.Matrix4();
    mesh.getMatrixAt(1, matrix);
    expect(matrix.elements[12]).toBe(8);
    expect(layer.placementAt(mesh, 1)).toBe("second");

    expect(set([moved])).toBe(true);
    expect(mesh.count).toBe(1);
    expect(layer.placementAt(mesh, 0)).toBe("second");
    expect(layer.placementAt(mesh, 1)).toBeNull();
    expect(layer.setStateColor("first", "critical")).toBe(false);
    expect(set([{ ...moved, floorId: "f-upper" }])).toBe(true);
    const upperMesh = layer.meshes[1]!;
    expect(mesh.visible).toBe(false);
    expect(upperMesh.visible && upperMesh.frustumCulled).toBe(true);
    expect((mesh.material as THREE.Material).clippingPlanes).not.toBe((upperMesh.material as THREE.Material).clippingPlanes);
    expect(layer.placementAt(mesh, 0)).toBeNull();
    expect(layer.placementAt(upperMesh, 0)).toBe("second");
    expect(layer.setStateColor("second", "critical")).toBe(true);
  } finally {
    layer.dispose();
  }
});

const pipe: Route = {
  id: "fixture-pipe", modelId: "fixture-house", system: "water", kind: "pipe", name: "Fixture pipe",
  lifecycle: "installed", certainty: "measured", flowState: "active", flowDirection: "forward",
  flowBasis: "declared", points: [[0, 0, 0], [1, 0, 0]], segments: [{ floorId: "f-lower", roomId: null }],
  endpoints: [], photoIds: [],
};

it("reuses route batches across equivalent filters and rebuilds on data or asset changes", () => {
  const { index, clip } = buildScene(FIXTURE_DIR);
  const layer = new RouteLayer(index, clip);
  const options = { tubes: true, loadedAssets: ["fixture-lower"] };
  const tube = () => index.overlay.floorGroups.get("f-lower")?.children.find((o) => o.name.startsWith("vh-tube-"));
  try {
    expect(layer.set([pipe], options)).toBe(true);
    const original = tube();
    expect(original).toBeDefined();
    expect(layer.set([pipe].filter(() => true), options)).toBe(false);
    expect(tube()).toBe(original);
    expect(layer.tick(0.01, true)).toBe(true);
    expect(layer.set([pipe], { ...options, loadedAssets: ["fixture-lower", "fixture-upper"] })).toBe(true);
    expect(tube()).not.toBe(original);
    expect(layer.set([{ ...pipe, flowState: "inactive" }], options)).toBe(true);
    expect(layer.tick(0.01, true)).toBe(false);
    expect(layer.set([pipe], { ...options, tubes: false })).toBe(true);
    expect(tube()).toBeUndefined();
  } finally {
    layer.dispose();
  }
});

it("refreshes palette colors on the existing marker instance and dashed line geometry", () => {
  const { index, clip } = buildScene(FIXTURE_DIR);
  const markers = new MarkerLayer(index, clip);
  const routes = new RouteLayer(index, clip);
  try {
    const draft = placement("__vh_draft__", 1);
    markers.set([draft], () => "live", (p) => p.floorId, () => "lamp_post");
    const mesh = markers.meshes[0]!;
    const version = mesh.instanceMatrix.version;
    routes.set([{ ...pipe, lifecycle: "planned" }], { tubes: true });
    const line = index.overlay.floorGroups.get("f-lower")!.children.find((o) =>
      o.name.startsWith("vh-routes-")) as THREE.LineSegments<THREE.BufferGeometry, THREE.LineDashedMaterial>;
    const position = line.geometry.getAttribute("position");

    const palette = getViewerPalette();
    setViewerPalette({ ...palette, marker: { ...palette.marker, live: 0x226666 }, routePlanned: 0x336699 });
    markers.refreshPalette();
    routes.refreshPalette();
    const color = new THREE.Color();
    mesh.getColorAt(0, color);
    expect(color.getHex()).toBe(0x226666);
    expect(mesh.name).toContain("lamp_post");
    expect(mesh.instanceMatrix.version).toBe(version);
    expect(markers.placementAt(mesh, 0)).toBe(draft.id);
    expect(line.material.color.getHex()).toBe(0x336699);
    expect(line.geometry.getAttribute("position")).toBe(position);
    expect(routes.hasLineDistances()).toBe(true);
  } finally {
    markers.dispose();
    routes.dispose();
    resetViewerPalette();
  }
});

it("applies focus clipping to late meshes and clears picking restrictions when a wall leaves the cut", () => {
  const clip = new ClipGroups(["f-lower"]);
  const face = () => new THREE.Mesh(undefined, new THREE.MeshBasicMaterial());
  const first = face();
  const second = face();
  const third = face();
  clip.attach(first, "f-lower", "first");
  clip.attach(third, "f-lower", "third");
  const initialCut = new Map([["first", 0.9]]);
  const above = new THREE.Vector3(0, 1, 0);
  expect(clip.setFocusCuts(initialCut)).toBe(true);
  expect(clip.keepsSurface("f-lower", "first", above)).toBe(false);
  expect(clip.setFocusCuts(initialCut)).toBe(false);
  clip.attach(second, "f-lower", "first");
  expect(clip.setFocusCuts(initialCut)).toBe(true);
  expect(second.material.clippingPlanes?.[2]?.constant).toBe(0.9);
  expect(clip.setFocusCuts(new Map([["third", 0.8]]))).toBe(true);
  expect(clip.keepsSurface("f-lower", "first", above)).toBe(true);
  expect(clip.keepsSurface("f-lower", "third", above)).toBe(false);
});

it("preserves the selected surface's outline buffer when hover moves", () => {
  const { index, clip, scene } = buildScene(FIXTURE_DIR);
  const highlighter = new Highlighter(scene);
  const selection = "s-r-l-a-floor";
  const hover = "s-w-u-diag--r-u-a";
  const selectedMesh = index.surfaceMesh.get(selection)!;
  const source = selectedMesh.geometry;
  try {
    highlighter.set(index, clip, [selection], null);
    const outline = highlighter.outlineNode!;
    const geometry = outline.geometry;
    highlighter.set(index, clip, [selection], hover);
    expect(outline.geometry).toBe(geometry);
    expect(outline.material).toMatchObject({ clippingPlanes: clip.planesFor(selection) });

    selectedMesh.position.x += 2;
    selectedMesh.updateMatrix();
    highlighter.set(index, clip, [selection], null);
    expect(outline.geometry).toBe(geometry);
    expect(outline.matrix.elements[12]).toBeCloseTo(2);

    selectedMesh.geometry = new THREE.BoxGeometry(1, 1, 1);
    highlighter.set(index, clip, [selection], hover);
    expect(outline.geometry).not.toBe(geometry);
  } finally {
    if (selectedMesh.geometry !== source) selectedMesh.geometry.dispose();
    selectedMesh.geometry = source;
    highlighter.dispose();
  }
});
