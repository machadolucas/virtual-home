import type { AssetCategory } from "@/db/schema";
import { isPlacementSymbol, SYMBOL_LABEL, type PlacementSymbol } from "@/house/model/placementSymbols";

// These shortcuts only filter explicit symbols. They never assign a category or system.
const climate: { value: string; label: string; symbols: PlacementSymbol[] }[] = [
  { value: "heat", label: "Heating", symbols: ["heat_pump_indoor", "heat_pump_outdoor", "radiator", "floor_heating"] },
  { value: "ventilation", label: "Ventilation", symbols: ["vent", "ventilation_machine", "fan"] },
];
const groups = [
  { value: "lights", label: "All lighting", symbols: [
    "ceiling_lamp", "wall_lamp", "floor_lamp", "lamp_post", "wall_spot", "floor_spot", "ceiling_spot",
    "spike_spot", "downlight", "led_bar_vertical", "led_bar_horizontal",
  ] },
  { value: "sensors", label: "All sensors", symbols: ["sensor", "motion_sensor"] },
  { value: "controls", label: "Switches and remotes", symbols: ["switch", "remote_control"] },
  { value: "network", label: "Network equipment", symbols: ["network_switch", "wifi_access_point", "router", "server_rack", "nas", "nvr"] },
  { value: "heating", label: "Heating and ventilation", symbols: climate.flatMap(group => group.symbols) },
  { value: "water", label: "Water fixtures", symbols: ["water_tap", "valve", "sink", "shower", "toilet", "hot_water_tank"] },
] satisfies { value: string; label: string; symbols: PlacementSymbol[] }[];

const bySymbol = new Map<PlacementSymbol, { value: string; label: string }>();
// Keep the combined directory filter and previously opened reviews valid. In
// Systems each marker belongs to exactly one shortcut and can suggest a kind.
export const houseSymbolGroups = [...groups, ...climate];
export const systemSymbolGroups = houseSymbolGroups.filter(group => group.value !== "heating");
for (const group of groups) {
  for (const symbol of group.symbols) bySymbol.set(symbol, group);
}

export function symbolFilterLabel(value: string) {
  if (value === "none") return "No saved symbol";
  if (isPlacementSymbol(value)) return SYMBOL_LABEL[value];
  return houseSymbolGroups.find(group => group.value === value)?.label ?? "Unavailable symbol";
}

export function matchesSymbol(value: string, symbol: PlacementSymbol | null) {
  if (!value) return true;
  if (symbol === null) return value === "none";
  if (value === "heat" || value === "ventilation") return !!climate.find(group => group.value === value)?.symbols.includes(symbol);
  return value === symbol || value === bySymbol.get(symbol)?.value;
}

// Appliance is the default when adding equipment. An explicit symbol can
// prefill the review only when every selected unit supports the same choice.
export function suggestedHouseCategory(rows: readonly {
  category: AssetCategory; houseSymbol: PlacementSymbol | null;
}[]): AssetCategory | undefined {
  let choice: AssetCategory | undefined;
  for (const { category, houseSymbol } of rows) {
    if (category !== "appliance") return;
    const suggested = matchesSymbol("lights", houseSymbol) ? "electrical"
      : matchesSymbol("network", houseSymbol) ? "network"
      : matchesSymbol("heating", houseSymbol) ? "hvac" : undefined;
    if (!suggested || (choice && choice !== suggested)) return;
    choice = suggested;
  }
  return choice;
}

// Keep the small optional shortlist narrower than the full symbol picker. In particular,
// a ventilation duct is unrelated to a radiator, even though both share a filter.
export function routeEquipmentShortlist<T extends { houseSymbol: PlacementSymbol }>(kind: string, rows: readonly T[]) {
  const matches = rows.filter(({ houseSymbol: symbol }) => {
    if (kind === "networking") return matchesSymbol("network", symbol);
    if (kind === "water") return matchesSymbol("water", symbol);
    if (kind === "ventilation" || kind === "heating") return matchesSymbol(kind === "heating" ? "heat" : kind, symbol);
    return false;
  });
  return matches.length <= 3 ? matches : [];
}

export function symbolTerms(symbol: PlacementSymbol | null) {
  if (!symbol) return "";
  const group = bySymbol.get(symbol);
  return [SYMBOL_LABEL[symbol], group?.label.replace(/^All /, ""), group?.value === "lights" && "lights",
    symbol === "wifi_access_point" && "wifi"].filter(Boolean).join(" ");
}

/** Counts follow the search and other filters. A choice remains visible even if it drops to zero. */
export function symbolOptions(all: readonly (PlacementSymbol | null)[], matching: readonly (PlacementSymbol | null)[], selected: string,
  scope: "directory" | "systems" = "directory") {
  const available = new Set(all);
  const counts = new Map<string, number>();
  for (const symbol of matching) {
    const value = symbol ?? "none";
    counts.set(value, (counts.get(value) ?? 0) + 1);
    const group = symbol && bySymbol.get(symbol);
    if (group) counts.set(group.value, (counts.get(group.value) ?? 0) + 1);
  }
  if (scope === "systems") {
    for (const group of climate) {
      counts.set(group.value, matching.filter(symbol => symbol && group.symbols.includes(symbol)).length);
    }
  }
  const shortcuts = (scope === "systems" ? houseSymbolGroups : groups)
    .filter(group => group.symbols.some(symbol => available.has(symbol))).map(group => group.value);
  const exact = [...available].filter(symbol => symbol !== null).sort((a, b) => SYMBOL_LABEL[a].localeCompare(SYMBOL_LABEL[b]));
  if (!exact.length && !selected) return [];
  const values = new Set([...shortcuts, ...exact]);
  if (available.has(null)) values.add("none");
  if (selected) values.add(selected);
  return [
    { value: "__all", label: "Any symbol" },
    ...[...values].map(value => ({ value, label: `${symbolFilterLabel(value)} (${counts.get(value) ?? 0})` })),
  ];
}
