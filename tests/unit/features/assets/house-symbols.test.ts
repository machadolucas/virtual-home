import { expect, it } from "vitest";
import { matchesSymbol, symbolFilterLabel, symbolOptions, symbolTerms } from "@/features/assets/houseSymbols";
import { PLACEMENT_SYMBOLS } from "@/house/model/placementSymbols";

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
