import { expect, it } from "vitest";
import { productKey } from "@/domain/productKey";
import { rankPairDevices } from "@/app/(app)/settings/home-assistant/pairing";
import type { ImportTarget } from "@/app/(app)/settings/home-assistant/importTargets";
import type { BrowserDevice, BrowserEntity } from "@/app/(app)/settings/home-assistant/RegistryBrowser";

const unit: ImportTarget = {
  value: "unit", label: "Pöytä  2", roomId: "office", hint: "Study", product: productKey("Acme", "X-2")!,
  hasBattery: false, primaryKind: null, reviewKey: "target", canPair: true,
};

function device(deviceId: string, patch: Partial<BrowserDevice> = {}): BrowserDevice {
  return {
    deviceId, canPair: true, name: "Generic", nameByUser: null, manufacturer: null, model: null, areaName: null,
    entryType: null, entityCount: 1, visibleEntityCount: 1, liveEntityCount: 0, deadEntityCount: 0,
    livenessUnmeasured: true, linkedAssetId: null, linkedAssetName: null, owners: [], reviewKey: deviceId,
    matchedReading: null, matchedReadingRegistryId: null,
    suggestedLocationId: null, suggestedLocationName: null, suggestedLocationSource: null, ...patch,
  };
}

function reading(entityId: string, patch: Partial<BrowserEntity> = {}): BrowserEntity {
  return {
    entityId, registryId: "reg-" + entityId, name: null, domain: entityId.split(".")[0]!,
    deviceClass: null, unitOfMeasurement: null, entityCategory: null, state: null, liveness: null, ...patch,
  };
}

const office = {
  suggestedLocationId: "office", suggestedLocationName: "Study", suggestedLocationSource: "confirmed" as const,
};
const product = { manufacturer: "ACME", model: "X-2" };

it("ranks evidence without choosing among identical devices or mistaking a suffix for a match", () => {
  const exact = { ...office, ...product, nameByUser: "  POYTA 2 " };
  const devices = [
    device("other", { name: "Pöytä 22", ...product, model: "X-2A" }),
    device("product", product), device("room", office), device("name", { name: "Pöytä 2" }),
    device("lighting", { ...office, ...product }), device("b", exact), device("a", exact),
  ];
  const before = structuredClone(devices);
  const rows = rankPairDevices(unit, devices, { a: [reading("light.first")], b: [reading("light.second")] }, "");
  expect(rows.map(row => [row.device.deviceId, row.reason])).toEqual([
    ["a", "Same name, room and model"], ["b", "Same name, room and model"],
    ["lighting", "Same room and model"], ["name", "Same name"], ["room", "Same room"],
    ["product", "Same make and model"], ["other", undefined],
  ]);
  expect(rows.slice(0, 2).map(row => row.reference)).toEqual(["light.first", "light.second"]);
  expect(devices).toEqual(before);
});

it("distinguishes confirmed rooms by ID and keeps a conflicting device visible with a warning", () => {
  const conflict = device("conflict", {
    ...office, ...product, nameByUser: "Pöytä 2", suggestedLocationId: "other-floor", areaName: "Attic",
  });
  const suggested = device("suggestion", { ...office, suggestedLocationSource: "suggested" });
  const rows = rankPairDevices(unit, [conflict, suggested, device("local", office)], {}, "");
  expect(rows.map(row => row.device.deviceId)).toEqual(["local", "conflict", "suggestion"]);
  expect(rows[1]).toMatchObject({
    differentRoom: true, reason: "Same name and model", hint: "Different confirmed room (Study) · Attic · ACME X-2 · Device …conflict",
  });
  expect(rows[2]?.reason).toBeUndefined();
  expect(rows[2]?.differentRoom).toBe(false);
  expect(rankPairDevices({ ...unit, roomId: undefined }, [conflict], {}, "")[0]?.differentRoom).toBe(false);
});

it("finds event controls by area, product, either name and visible readings while retaining their stable reference", () => {
  const remote = device("control", { ...product, name: "Factory title", nameByUser: "Dimmer", areaName: "Yläkerta" });
  const readings = { control: [
    reading("event.up"), reading("event.down", { name: "Night scene" }),
    reading("sensor.percent", { entityCategory: "diagnostic" }),
    reading("event.secret", { hiddenBy: "user" }), reading("event.disabled", { disabledBy: "integration" }),
    reading("event.ignored", { ignored: true }),
  ], neighbour: [reading("event.downstairs")] };
  const search = (query: string) => rankPairDevices(unit, [remote, device("neighbour")], readings, query);
  for (const query of ["event.down", "DIMMER   ylakerta night", "factory X-2", "sensor.percent"]) {
    expect(search(query)).toMatchObject([{ device: { deviceId: "control" }, name: "Dimmer", reference: "event.up" }]);
  }
  expect(search("event.down")[0]?.hint).toContain("event.down");
  for (const query of ["event.secret", "event.disabled", "ignored", "event.downstair", "night percent", "event.down up", "up down"]) {
    expect(search(query)).toEqual([]);
  }
  expect(rankPairDevices(unit, [{ ...remote, model: "X.2" }], readings, "x.2")).toHaveLength(1);
});

it("keeps unavailable controls and a different possible equipment match explicit", () => {
  const remote = device("silent", { deadEntityCount: 1, livenessUnmeasured: false,
    possible: { id: "another", name: "Existing unit", room: "Study" } });
  const row = rankPairDevices(unit, [remote], {}, "")[0]!;
  expect(row).toMatchObject({ offline: true, anotherMatch: "Existing unit" });
  expect(row.hint).toContain("No live readings");
  expect(row.hint).toContain("Existing unit");
  expect(rankPairDevices({ ...unit, value: "another" }, [remote], {}, "")[0]?.anotherMatch).toBeUndefined();
});

it("never restores ineligible choices through search or promotes unknown titles and guessed locations", () => {
  const devices = [
    device("blocked", { canPair: false }), device("old", { canPair: undefined }),
    device("ignored", { ignored: true }), device("service", { entryType: "service" }),
    device("owned", { owners: [{ id: "another", name: "Other", wholeDevice: false }] }),
    device("unknown", { name: "Unknown", ...office, suggestedLocationSource: "suggested" }),
  ];
  expect(rankPairDevices({ ...unit, canPair: undefined }, devices, {}, "")).toEqual([]);
  const rows = rankPairDevices({ ...unit, label: "Unknown" }, devices, {}, "");
  expect(rows).toMatchObject([{ device: { deviceId: "unknown" }, differentRoom: false }]);
  expect(rows[0]?.reason).toBeUndefined();
  expect(rankPairDevices(unit, devices, {}, "generic")).toEqual([]);
});
