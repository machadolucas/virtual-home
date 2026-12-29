import { expect, it } from "vitest";
import { matchesSymbol, routeEquipmentShortlist, suggestedHouseCategory, symbolFilterLabel, symbolOptions, symbolTerms, systemSymbolGroups } from "@/features/assets/houseSymbols";
import { PLACEMENT_SYMBOLS } from "@/house/model/placementSymbols";

it("suggests a category only for consistent Appliance symbols", () => {
  const lamp = { category: "appliance", houseSymbol: "floor_spot" } as const;
  const router = { ...lamp, houseSymbol: "router" } as const;
  expect(suggestedHouseCategory([])).toBeUndefined();
  expect(suggestedHouseCategory([lamp, { ...lamp, houseSymbol: "wall_lamp" }])).toBe("electrical");
  expect(suggestedHouseCategory([router])).toBe("network");
  expect(suggestedHouseCategory([{ ...lamp, houseSymbol: "vent" }, { ...lamp, houseSymbol: "radiator" }])).toBe("hvac");
  expect(suggestedHouseCategory([router, lamp])).toBeUndefined();
  expect(suggestedHouseCategory([{ ...lamp, category: "other" }])).toBeUndefined();
  for (const houseSymbol of [null, "switch", "valve", "water_tap", "motion_sensor", "generic"] as const) {
    expect(suggestedHouseCategory([lamp, { ...lamp, houseSymbol }])).toBeUndefined();
  }
});

it("offers only short, relevant lists of House symbols next to new route groups", () => {
  const rows = (["floor_heating", "ventilation_machine", "valve", "hot_water_tank", "router", "sensor"] as const)
    .map(houseSymbol => ({ houseSymbol }));
  expect(routeEquipmentShortlist("heating", rows)).toEqual([rows[0]]);
  expect(routeEquipmentShortlist("ventilation", rows)).toEqual([rows[1]]);
  expect(routeEquipmentShortlist("water", rows)).toEqual(rows.slice(2, 4));
  expect(routeEquipmentShortlist("networking", rows)).toEqual([rows[4]]);
  expect(routeEquipmentShortlist("wastewater", rows)).toEqual([]);
  expect(routeEquipmentShortlist("", rows)).toEqual([]);
  expect(routeEquipmentShortlist("water", [...rows, ...rows])).toEqual([]);
});

it("separates heating and ventilation in Systems even above the suggestion limit", () => {
  const all = ["ventilation_machine", "fan", "vent", "vent", "radiator", "heat_pump_indoor", "floor_heating"] as const;
  for (const symbol of all) {
    expect(systemSymbolGroups.filter(group => matchesSymbol(group.value, symbol))).toHaveLength(1);
    expect(matchesSymbol("heating", symbol)).toBe(true);
  }
  const systems = symbolOptions(all, all, "", "systems").map(row => row.label);
  expect(systems).toContain("Heating (3)");
  expect(systems).toContain("Ventilation (4)");
  expect(systems).toContain("Heating and ventilation (7)");
  const directory = symbolOptions(all, all, "").map(row => row.label);
  expect(directory).toContain("Heating and ventilation (7)");
  expect(directory).not.toContain("Heating (3)");
  expect(all.filter(symbol => matchesSymbol("ventilation", symbol))).toEqual(all.slice(0, 4));
  expect(all.filter(symbol => matchesSymbol("heat", symbol))).toEqual(all.slice(4));
  expect(routeEquipmentShortlist("ventilation", all.map(houseSymbol => ({ houseSymbol })))).toEqual([]);
});

it("keeps precise markers distinct from shortcuts and counts against the other filters", () => {
  const available = ["ceiling_lamp", "wall_lamp", "wall_lamp", "motion_sensor", "wifi_access_point", null] as const;
  const matching = available.slice(1, 4);
  const choices = symbolOptions(available, matching, "");
  expect(choices.map(choice => choice.label)).toEqual([
    "Any symbol", "All lighting (2)", "All sensors (1)", "Network equipment (0)",
    "Ceiling lamp (0)", "Motion sensor (1)", "Wall lamp (2)", "Wi-Fi access point (0)", "No saved symbol (0)",
  ]);
  expect(available.filter(symbol => matchesSymbol("lights", symbol))).toEqual(["ceiling_lamp", "wall_lamp", "wall_lamp"]);
  expect(available.filter(symbol => matchesSymbol("wall_lamp", symbol))).toEqual(["wall_lamp", "wall_lamp"]);
  expect(available.filter(symbol => matchesSymbol("none", symbol))).toEqual([null]);
  expect(symbolTerms("wifi_access_point")).toContain("wifi");
  expect(symbolTerms("wifi_access_point")).not.toContain("light");
  expect(symbolTerms("wall_spot")).toContain("lights");
  expect(matchesSymbol("lights", "switch")).toBe(false);
  expect(matchesSymbol("none", "generic")).toBe(false);
});

it("keeps a removed option visible without widening the selection or offering unused symbols", () => {
  expect(symbolOptions([null], [null], "")).toEqual([]);
  expect(symbolOptions([null], [], "ceiling_lamp")).toContainEqual({ value: "ceiling_lamp", label: "Ceiling lamp (0)" });
  expect(matchesSymbol("ceiling_lamp", null)).toBe(false);
  for (const symbol of PLACEMENT_SYMBOLS) {
    expect(matchesSymbol(symbol, symbol)).toBe(true);
    expect(matchesSymbol("invalid", symbol)).toBe(false);
    expect(symbolTerms(symbol)).toContain(symbolFilterLabel(symbol));
  }
});
