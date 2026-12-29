import { expect, it } from "vitest";
import { resolveRouteFocus, systemsScope } from "@/features/assets/routeFocus";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import type { SystemRow } from "@/server/queries/assets/systems";

const water: SystemRow = {
  id: "water", name: "Supply", kind: "water", status: "active", description: null, updatedAtMs: 1,
  members: [], declaredLocations: [], memberLocationNames: [],
};
const cold: SystemRoute = {
  id: "a:branch", name: "To basin", medium: "cold_water", lifecycle: "installed", certainty: "observed",
  isEstimated: true, systemId: water.id, modelRevisionId: "model", updatedAtMs: 1, available: true,
  lengthM: 2, places: ["Kitchen"], endpoints: [], nominalSize: null,
};
const hot: SystemRoute = { ...cold, id: "b:branch", medium: "hot_water", lifecycle: "planned", systemId: null };
const catalogue = Map.groupBy([cold, hot], row => row.systemId);

it("keeps the normal overview and system navigation separate from a House route request", () => {
  const scope = (query: string) => systemsScope(new URLSearchParams(query));
  expect(scope("")).toEqual({ systemId: undefined });
  expect(scope("system=water")).toEqual({ systemId: "water" });
  expect(scope("system=water&system=water")).toEqual({ systemId: "" });
  expect(scope("route=a%3Abranch")).toEqual({ routeId: cold.id });
  for (const query of ["route=", "route=a&route=b", "route=a&route=a", "route=a&system=water", "system=&route=a"]) {
    expect(scope(query)).toEqual({ routeId: "" });
  }
});

it("uses the current assignment and preserves the exact route even for two identical names", () => {
  expect(resolveRouteFocus(cold.id, catalogue, [water])).toMatchObject({ system: water, route: cold });
  const unassigned = resolveRouteFocus(hot.id, catalogue, [water]);
  expect(unassigned).toMatchObject({ system: null, route: hot });
  expect(new URL(unassigned!.href, "https://example.test").searchParams.get("sel")).toBe("route:b:branch");
  const linked = { ...hot, systemId: water.id };
  const updated = Map.groupBy([cold, linked], row => row.systemId);
  expect(resolveRouteFocus(hot.id, updated, [water])).toMatchObject({ system: water, route: linked });
});

it("does not offer an action for a missing, obsolete, inconsistent or unlocatable route", () => {
  expect(resolveRouteFocus("other", catalogue, [water])).toBeNull();
  expect(resolveRouteFocus(cold.id, catalogue, [])).toBeNull();
  expect(resolveRouteFocus(cold.id, new Map([[null, [cold]]]), [water])).toBeNull();
  for (const route of [
    { ...cold, available: false }, { ...cold, lifecycle: "removed" as const },
    { ...hot, id: "invalid/id" }, { ...hot, id: "x".repeat(65) }, { ...hot, id: "" },
  ]) {
    expect(resolveRouteFocus(route.id, new Map([[route.systemId, [route]]]), [water])).toBeNull();
  }
});
