import { expect, it } from "vitest";
import { routeReferences } from "@/features/projects/routeReferences";

it("keeps similar runs distinct without numbering separate floors of the same route", () => {
  const east = { id: "route-east-00000001", name: "Dining run", medium: "supply_air" };
  const west = { ...east, id: "route-west-00000002", name: "  DINING run " };
  const water = { ...east, id: "water", medium: "cold_water" };
  expect(routeReferences([east, east, water])).toEqual(new Map());
  const twins = routeReferences([east, east, water, west]);
  expect(twins.get(east.id)).toBe("Ref …00000001");
  expect(twins.get(west.id)).toBe("Ref …00000002");
  expect(twins.has(water.id)).toBe(false);
  const colliding = { ...east, id: "route-attic-00000001" };
  const three = routeReferences([west, colliding, east]);
  expect(three.get(east.id)).toBe("Ref " + east.id);
  expect(three.get(colliding.id)).toBe("Ref " + colliding.id);
  expect(three.get(west.id)).toBe(twins.get(west.id));
});

it("adds references when only the whitespace between words differs", () => {
  const run = { id: "route-east-00000001", name: "Kitchen drain", medium: "waste" };
  const twin = { ...run, id: "route-west-00000002", name: "Kitchen   \t drain" };
  const other = { ...run, id: "route-west-00000003", name: "Kitchendrain" };
  expect(routeReferences([run, twin, other])).toEqual(new Map([
    [run.id, "Ref …00000001"], [twin.id, "Ref …00000002"],
  ]));
});
