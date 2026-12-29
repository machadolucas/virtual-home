import { expect, it } from "vitest";
import { batteryDisplay } from "@/features/assets/battery";
import { issueCounts, matchesIssue } from "@/features/assets/equipmentIssues";

const plain = { linkState: null, battery: null, overdueTaskCount: 0 };
const battery = (rawState: string | null, isStale = false) => batteryDisplay({
  rawState, isStale, thresholdPct: 15, staleHours: 24, nowMs: 2000, lastUpdatedMs: 1000,
});

it("counts affected units once per issue, excluding absent links and retired connections", () => {
  expect(issueCounts([
    plain, { ...plain, linkState: "retired" }, { ...plain, linkState: "active", battery: battery("15.1") },
    { linkState: "missing", battery: battery("15"), overdueTaskCount: 3 },
  ], "")).toEqual([{ value: "missing", count: 1 }, { value: "low", count: 1 }, { value: "due", count: 1 },
    { value: "battery", count: 2 }]);
  expect(matchesIssue("", plain)).toBe(true);
});

it("separates unavailable or stale readings from a fresh zero and keeps a zero-result filter clearable", () => {
  expect(issueCounts([
    plain, { ...plain, battery: battery(null) }, { ...plain, battery: battery("1", true) },
    { ...plain, battery: battery("0") }, { ...plain, battery: battery("12 volts") },
    { ...plain, battery: battery("unavailable") },
  ], "missing")).toEqual([{ value: "missing", count: 0 }, { value: "low", count: 1 }, { value: "unread", count: 4 },
    { value: "battery", count: 5 }]);
});
