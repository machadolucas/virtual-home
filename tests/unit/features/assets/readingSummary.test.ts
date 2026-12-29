import { describe, expect, it } from "vitest";
import { readingGroup, readingValue } from "@/features/assets/readingSummary";
import type { EquipmentReading, ReadingKind } from "@/server/queries/ha/equipmentReadings";

function reading(kind: ReadingKind, value: EquipmentReading["value"], status: EquipmentReading["status"] = "available"): EquipmentReading {
  return { kind, address: kind + "." + value, name: "Sample", value, status, assetIds: ["one"], reportedAtMs: null, updatedAtMs: null };
}

describe("equipment reading summaries", () => {
  it("counts known lights and keeps missing states out of both totals", () => {
    const rows = [reading("light", "off"), reading("light", "on", "stale"), reading("light", null, "pending"),
      reading("light", "on"), reading("light", null, "unavailable")];
    const lights = readingGroup("light", rows);
    expect(lights).toMatchObject({ on: 1, known: 2, summary: "1 on" });
    expect(lights.sorted.map(readingValue)).toEqual(["On", "Off", "On", "Waiting", "Unavailable"]);
    expect(rows[0]?.value).toBe("off");
    expect(readingGroup("light", [rows[1]!]).summary).toBe("No current data");
    expect(readingGroup("light", [rows[0]!]).summary).toBe("0 on");
  });

  it("ranks individual meters without summing, guessing direction or losing zero", () => {
    const group = readingGroup("power", [reading("power", 0), reading("power", -900), reading("power", 8400, "stale"),
      reading("power", 104), reading("power", 205.5), reading("power", null, "unavailable")]);
    expect(group).toMatchObject({ low: -900, high: 205.5, peak: 900, known: 4, summary: "205.5 W max" });
    expect(group.sorted.map(readingValue)).toEqual(["205.5 W", "104 W", "0 W", "-900 W", "8,400 W", "Unavailable"]);
    expect(readingValue(reading("power", 0.0002))).toBe("<0.01 W");
  });

  it("keeps binary meanings separate and refuses a current summary for a disconnected snapshot", () => {
    expect(readingValue(reading("occupancy", "off"))).toBe("Clear");
    expect(readingValue(reading("door", "on"))).toBe("Open");
    expect(readingValue(reading("window", "off"))).toBe("Closed");
    expect(readingValue(reading("humidity", 12.36))).toBe("12.36%");
    expect(readingValue(reading("temperature", -2.1))).toBe("-2.1 °C");
    expect(readingGroup("temperature", [reading("temperature", 45, "stale")]).summary).toBe("No current data");
  });
});
