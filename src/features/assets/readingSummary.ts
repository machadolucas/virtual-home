import type { EquipmentReading, ReadingKind } from "@/server/queries/ha/equipmentReadings";

export const readingLabels = {
  light: "Lights", power: "Power", temperature: "Temperature", humidity: "Humidity",
  switch: "Switches", occupancy: "Occupancy", door: "Doors", window: "Windows",
} satisfies Record<ReadingKind, string>;
export const readingOrder = Object.keys(readingLabels) as ReadingKind[];
const numeric = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

function format(value: number, kind: ReadingKind) {
  const magnitude = value !== 0 && Math.abs(value) < 0.01 ? (value > 0 ? "<0.01" : ">−0.01") : numeric.format(value);
  return magnitude + (kind === "power" ? " W" : kind === "temperature" ? " °C" : "%");
}

export function stateLabel(kind: ReadingKind, on: boolean) {
  if (kind === "occupancy") return on ? "Detected" : "Clear";
  if (kind === "door" || kind === "window") return on ? "Open" : "Closed";
  return on ? "On" : "Off";
}

export function readingValue(row: EquipmentReading) {
  if (row.status === "pending") return "Waiting";
  if (row.status === "unavailable" || row.value === null) return "Unavailable";
  return typeof row.value === "number" ? format(row.value, row.kind) : stateLabel(row.kind, row.value === "on");
}

export type ReadingGroup = ReturnType<typeof readingGroup>;

export function readingGroup(kind: ReadingKind, rows: EquipmentReading[]) {
  const binary = !["power", "temperature", "humidity"].includes(kind);
  const known = rows.filter(row => row.status === "available" && row.value !== null);
  const on = known.filter(row => row.value === "on").length;
  const values = known.flatMap(row => typeof row.value === "number" ? [row.value] : []);
  const high = values.length ? Math.max(...values) : null;
  const low = values.length ? Math.min(...values) : null;
  const peak = high === null || low === null ? 0 : Math.max(Math.abs(high), Math.abs(low));
  const summary = !known.length ? "No current data" : binary ? `${on} ${stateLabel(kind, true).toLowerCase()}`
    : high !== null ? format(high, kind) + (high === low ? "" : " max") : "No values";
  // Compare readings individually. Meters can include each other and sometimes measure export.
  const sorted = rows.toSorted((a, b) => {
    const status = Number(b.status === "available") - Number(a.status === "available");
    if (status || a.status !== "available") return status;
    if (typeof a.value === "number" && typeof b.value === "number") return b.value - a.value;
    return Number(b.value === "on") - Number(a.value === "on");
  });
  return { kind, binary, on, summary, low, high, peak, known: known.length, sorted };
}
