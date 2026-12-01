import { expect, it } from "vitest";
import { EMPTY_LABEL_PREFERENCES } from "@/house/model/labelPreferences";
import { buildManifestIndex } from "@/house/model/manifestIndex";
import { recordedRoutePlaces } from "@/house/model/recordedRoutePlaces";
import type { RoutePointPlace, Vec3 } from "@/house/model/types";
import { FIXTURE_DIR, loadManifest } from "./glb";

const index = buildManifestIndex(loadManifest(FIXTURE_DIR));
const labels = { ...EMPTY_LABEL_PREFERENCES, names: { "r-l-a": "Workshop" } };
const lower = { floorId: "f-lower", roomId: "r-l-a" };
const upper = { floorId: "f-upper", roomId: "r-u-a" };
const unknown = { floorId: null, roomId: null };
const pointsFor = (places: RoutePointPlace[]) => places.map((): Vec3 => [1, 0, 1]);

it("reads the final riser vertex and preserves returning rooms and unrecorded stretches", () => {
  const pointPlaces = [lower, lower, unknown, lower, upper];
  expect(recordedRoutePlaces({ points: pointsFor(pointPlaces), pointPlaces, segments: pointPlaces.slice(0, -1) }, index, labels))
    .toEqual(["Workshop · Lower floor", "Location not recorded", "Workshop · Lower floor", "Upper room · Upper floor"]);
});

it("respects legacy span assignments, unresolved references, floor-only points and conflicting rooms", () => {
  const segments = [
    { floorId: "f-lower", roomId: null },
    { floorId: "retired-floor", roomId: null },
    { floorId: "f-upper", roomId: "r-l-a" },
    upper,
  ];
  expect(recordedRoutePlaces({ points: pointsFor([...segments, upper]), segments }, index, labels)).toEqual([
    "Lower floor · Room not recorded", "Location unavailable", "Upper floor · Room assignment unavailable", "Upper room · Upper floor",
  ]);
});
