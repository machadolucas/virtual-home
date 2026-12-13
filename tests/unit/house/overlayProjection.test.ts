import { Group, OrthographicCamera, PerspectiveCamera, Vector3 } from "three";
import { expect, it, vi } from "vitest";
import type { ManifestIndex } from "@/house/model/manifestIndex";
import { createSceneIndex } from "@/house/scene/SceneIndex";
import { OverlayNode, OverlayProjection } from "@/house/scene/overlayProjection";

it.each([
  new PerspectiveCamera(55, 2, 0.1, 100),
  new OrthographicCamera(-4, 4, 2, -2, 0.1, 100),
])("projects from the active $type and tracks CSS viewport resizes", (camera) => {
  const projection = new OverlayProjection();
  const parent = new Group();
  parent.position.set(1, 0, 0);
  parent.add(camera);
  camera.position.set(0, 0, 5);
  const point = new Vector3(1.1, 1, 0);

  expect(projection.update(camera, 800, 400)).toBe(true);
  expect(projection.project(point, 40)).toBe(true);
  const expected = point.clone().project(camera);
  expect(projection.x).toBeCloseTo((expected.x / 2 + 0.5) * 800);
  expect(projection.y).toBeCloseTo((0.5 - expected.y / 2) * 400);
  expect(projection.depth).toBeCloseTo(expected.z);
  expect(projection.update(camera, 800, 400)).toBe(false);
  expect(projection.update(camera, 400, 200)).toBe(true);
  expect(projection.project(point, 40)).toBe(true);
  expect(projection.x).toBeCloseTo((expected.x / 2 + 0.5) * 400);
  expect(projection.project(new Vector3(0, 0, 7), 24)).toBe(false);
  expect(projection.project(new Vector3(500, 0, 0), 24)).toBe(false);
});

it("keeps targets within the edge margin and refreshes hidden group state", () => {
  const projection = new OverlayProjection();
  const camera = new OrthographicCamera(-4, 4, 4, -4, 0.1, 100);
  const index = createSceneIndex({} as ManifestIndex);
  const floor = new Group();
  index.floorNodes.set("floor", [floor]);
  projection.update(camera, 400, 400);
  expect(projection.project(new Vector3(-5.2, 0, -2), 64)).toBe(true);
  expect(projection.project(new Vector3(-5.4, 0, -2), 64)).toBe(false);
  expect(projection.groupVisible(index, "floor")).toBe(true);

  floor.visible = false;
  projection.update(camera, 400, 400);
  expect(projection.groupVisible(index, "floor")).toBe(false);

  floor.visible = true;
  index.hiddenGroups.add("floor");
  projection.update(camera, 400, 400);
  expect(projection.groupVisible(index, "floor")).toBe(false);
});

it("writes visibility and transform only when the rendered values change", () => {
  let hidden = true;
  const visibility = vi.fn((value: boolean) => { hidden = value; });
  const transform = vi.fn();
  const element = {
    get hidden() { return hidden; },
    set hidden(value) { visibility(value); },
    style: { set transform(value: string) { transform(value); } },
  } as unknown as HTMLButtonElement;
  const node = new OverlayNode(element);
  node.hide();
  node.place(1.2, 2.4);
  node.place(1.3, 2.2);
  node.hide();
  node.hide();
  node.place(1.3, 2.4);
  expect(visibility.mock.calls).toEqual([[false], [true], [false]]);
  expect(transform.mock.calls).toEqual([["translate3d(1px, 2px, 0)"]]);
});
