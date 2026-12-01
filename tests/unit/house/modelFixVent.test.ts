import { describe, expect, it } from "vitest";
import { currentFittingPoint, currentFittingRoute, sameMeasuredVent } from "@/house/modelFixVent";
import type { Route } from "@/house/model/types";
import type { ModelFixViewpoint } from "@/house/modelFixTypes";

const route: Route = {
  id: "duct", modelId: "fixture", name: "Fixture duct", system: "ventilation", kind: "duct",
  points: [[0, 2, 0], [1, 2, 0], [2, 2, 0]], pointIds: ["inlet", "middle", "outlet"],
  pointKinds: ["vertex", "junction", "outlet"], segments: [], endpoints: [], photoIds: [],
  certainty: "observed", lifecycle: "installed", flowState: "active",
};
const original: NonNullable<ModelFixViewpoint["fittingObservation"]> = {
  routeId: route.id, floorId: "ground", roomId: "fixture-room", method: "two_aims",
  position: [1.9, 2, 0], modeledPosition: [2, 2, 0], targetPointId: "outlet",
  selectedSpan: [[1, 2, 0], [2, 2, 0]], wallInward: [1, 0, 0],
};

describe("saved fitting review", () => {
  it("keeps current duct inspection available on a different revision without comparing coordinates", () => {
    expect(currentFittingRoute([route], original.routeId)).toBe(route);
    expect(currentFittingPoint(route, original, false)).toBeUndefined();
    expect(currentFittingRoute([{ ...route, needsReconciliation: true }], original.routeId)).toBeUndefined();
    expect(currentFittingRoute([{ ...route, lifecycle: "removed" }], original.routeId)).toBeUndefined();
  });

  it("uses the exact stable vertex and refuses an explicitly deleted identity at the same position", () => {
    const moved: Route = { ...route, points: [[0, 2, 0], [1, 2, 0], [1.92, 2, 0]] };
    expect(currentFittingPoint(moved, original, true)).toEqual({ position: [1.92, 2, 0], reassignedPlace: null });
    expect(currentFittingPoint({ ...route, pointIds: ["inlet", "middle", "replacement"] }, original, true)).toBeUndefined();
    expect(sameMeasuredVent(original, { ...original, targetPointId: "replacement", modeledPosition: [1.93, 2, 0] })).toBe(true);
    expect(sameMeasuredVent(original, { ...original, roomId: "another-room" })).toBe(false);
  });

  it("names a new assignment of the same stable point only in a verified coordinate frame", () => {
    const originalPlace = { floorId: original.floorId, roomId: original.roomId };
    const newPlace = { floorId: "upper", roomId: "other-room" };
    const reassigned = { ...route, pointPlaces: [originalPlace, originalPlace, newPlace] };
    expect(currentFittingPoint(reassigned, original, true)).toEqual({
      position: original.modeledPosition,
      reassignedPlace: newPlace,
    });
    expect(currentFittingPoint(reassigned, original, false)).toBeUndefined();
    expect(currentFittingPoint(reassigned, { ...original, targetPointId: undefined }, true)).toBeUndefined();
    expect(currentFittingRoute([reassigned], original.routeId)).toBe(reassigned);

    const duplicate = { ...reassigned, pointIds: ["inlet", "outlet", "outlet"] };
    expect(currentFittingPoint(duplicate, original, true)).toBeUndefined();
  });

  it("allows a legacy endpoint only when it exactly and uniquely matches in the capture revision", () => {
    const legacy = { ...original, targetPointId: undefined };
    expect(currentFittingPoint(route, legacy, true)).toEqual({ position: original.modeledPosition, reassignedPlace: null });
    expect(currentFittingPoint(route, legacy, false)).toBeUndefined();
    expect(currentFittingPoint({ ...route, points: [[2, 2, 0], [1, 2, 0], [2, 2, 0]] }, legacy, true)).toBeUndefined();
    expect(currentFittingPoint({ ...route, points: [[0, 2, 0], [1, 2, 0], [1.99, 2, 0]] }, legacy, true)).toBeUndefined();
  });
});
