import { expect, it } from "vitest";
import { houseSetupGroups } from "@/features/assets/houseSetup";
import type { HouseGroupCandidate } from "@/server/queries/assets/houseGroups";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";

function unit(houseSymbol: HouseGroupCandidate["houseSymbol"], id = String(houseSymbol)): HouseGroupCandidate {
  return {
    id, name: "Water", houseSymbol, locationPath: null, status: "installed", reference: "", reviewHash: "0".repeat(64),
  };
}

function run(medium: SystemRoute["medium"], patch: Partial<SystemRoute> = {}): SystemRoute {
  return {
    id: medium, name: "Lighting", medium, lifecycle: "installed", certainty: "inferred", isEstimated: true,
    systemId: null, modelRevisionId: "rev", updatedAtMs: 1, available: true, lengthM: 1,
    places: [], endpoints: [], nominalSize: null, ...patch,
  };
}

it("combines only corresponding House symbols and infrastructure media, without guessing by name", () => {
  const groups = houseSetupGroups([
    unit("heat_pump_indoor"), unit("fan"), unit("vent"), unit("valve"), unit("router"),
    unit("downlight"), unit("remote_control"), unit("motion_sensor"), unit("generic"),
  ], [
    run("extract_air"), run("supply_air"), run("heating_water"), run("cold_water"), run("hot_water"),
    run("waste"), run("drain", { lifecycle: "planned" }), run("electricity"), run("fiber"), run("gas"),
    run("ethernet", { systemId: "old" }), run("coax", { available: false }), run("drain", { lifecycle: "removed" }),
  ], []);
  expect(groups[0]?.key).toBe("ventilation");
  expect(Object.fromEntries(groups.map(group => [group.key, {
    kind: group.kind, units: group.equipment.map(row => row.id), runs: group.routes.map(row => row.id),
  }]))).toEqual({
    lights: { kind: "electrical", units: ["downlight"], runs: [] },
    electrical: { kind: "electrical", units: [], runs: ["electricity"] },
    controls: { kind: "other", units: ["remote_control"], runs: [] },
    sensors: { kind: "other", units: ["motion_sensor"], runs: [] },
    heat: { kind: "heating", units: ["heat_pump_indoor"], runs: ["heating_water"] },
    ventilation: { kind: "ventilation", units: ["fan", "vent"], runs: ["extract_air", "supply_air"] },
    network: { kind: "networking", units: ["router"], runs: ["fiber"] },
    water: { kind: "water", units: ["valve"], runs: ["cold_water", "hot_water"] },
    wastewater: { kind: "wastewater", units: [], runs: ["waste", "drain"] },
  });
});

it("excludes active conflicts but keeps distinct equipment-only names of a shared kind", () => {
  const candidates = [unit("ceiling_lamp"), unit("sensor"), unit("switch"), unit("fan"), unit("radiator"), unit("sink")];
  const groups = houseSetupGroups(candidates, [run("electricity"), run("waste"), run("extract_air")], [
    { status: "active", name: "Main panel", kind: "electrical" },
    { status: "active", name: "  SWITCHES  and    remotes ", kind: "other" },
    { status: "active", name: "Exhaust", kind: "ventilation" },
    { status: "active", name: " WATER ", kind: "irrigation" },
    { status: "active", name: "Radiators", kind: "heating" },
    { status: "decommissioned", name: "Wastewater", kind: "wastewater" },
  ]);
  expect(groups.map(row => row.name)).toEqual(["Lighting", "Sensors", "Wastewater"]);
});

it("keeps every eligible row available for a subset review beyond either save limit", () => {
  const units = Array.from({ length: 201 }, (_, i) => unit("fan", String(i)));
  const routes = Array.from({ length: 201 }, (_, i) => run("supply_air", { id: String(i) }));
  const groups = houseSetupGroups(units, routes, []);
  expect(groups).toHaveLength(1);
  expect(groups[0]?.equipment).toEqual(units);
  expect(groups[0]?.routes).toEqual(routes);
});
