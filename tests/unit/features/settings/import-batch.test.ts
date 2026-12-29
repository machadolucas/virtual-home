import { describe, expect, it } from "vitest";
import { acrossRoomGroups, adoptionGroups, adoptionPicks } from "@/app/(app)/settings/home-assistant/adoptionGroups";
import { browserEntity } from "@/app/(app)/home-assistant/browserEntity";
import { isBatteryPercentage } from "@/features/assets/equipmentEntityRole";
import type { RegistryEntityRow } from "@/server/queries/ha/registry";
import { DEVICE_LIST_STEP, filterDevices, shownDeviceGroups } from "@/app/(app)/settings/home-assistant/deviceFilters";
import {
  chooseReading, confirmedRoom, deviceReference, duplicateNames, importChunks, needsReview, saveChunks, suggestedCategory, type PickedDevice,
} from "@/app/(app)/settings/home-assistant/importBatch";
import type { BrowserDevice, BrowserEntity } from "@/app/(app)/settings/home-assistant/RegistryBrowser";

function pick(index: number): PickedDevice {
  return {
    device: { deviceId: `device${index}`, reviewKey: `key${index}`, name: "Similar names", entryType: null,
      suggestedLocationSource: "confirmed", suggestedLocationId: "room" } as BrowserDevice,
    category: "electrical", readings: [],
  };
}

function reading(domain: string, registryId: string) {
  return { domain, registryId, entityId: domain + "." + registryId } as BrowserEntity;
}

describe("suggested imports", () => {
  const ready = (i: number): BrowserDevice => ({ ...pick(i).device, name: "Light " + i, owners: [],
    linkedAssetId: null, suggestedLocationName: "Room", firstSeenMs: i, adoption: "ready" });
  const floor = (devices: BrowserDevice[]) => [{ floorName: "Downstairs", floorId: "lower",
    areas: [{ areaId: "hall", areaName: "Hall", devices }] }];
  it("keeps suggestions in one request, groups by room identity, and leaves binding decisions explicit", () => {
    const devices = Array.from({ length: 51 }, (_, i) => ready(i));
    devices.push({ ...ready(52), suggestedLocationId: "different" });
    const entities = Object.fromEntries(devices.map((row, i) => [row.deviceId,
      [{ ...reading("light", "bulb" + i), liveness: "live" as const }]]));
    const { batches } = adoptionGroups(floor(devices), entities);
    expect(batches.map(row => [row.devices.length, row.latest])).toEqual([[1, 52], [1, 50], [50, 49]]);
    const large = batches[2]!;
    expect(large.type).toBe("Lighting");
    const picks = [...adoptionPicks(large, entities).values()];
    const chunks = importChunks("owner", picks, "request");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.input.devices[0]).toMatchObject({ guided: "ready", category: "electrical", entities: [], mappedLocationId: "room" });
    expect(needsReview(picks[0]!, { ...ready(0), adoption: "check" })).toBe(true);
    expect(needsReview(picks[0]!, ready(0))).toBe(false);
  });
  it("separates decisions and never treats an ambiguous or unavailable device as ready", () => {
    const possible = { id: "unit", name: "Fixture", room: "Room" };
    const { batches, check, place } = adoptionGroups(floor([ready(1),
      { ...ready(2), adoption: "match", possible }, { ...ready(3), adoption: "check" },
      { ...ready(4), adoption: "place", suggestedLocationId: null, suggestedLocationSource: null }, { ...ready(5), ignored: true },
      { ...ready(6), linkedAssetId: "old" }, { ...ready(7), entryType: "service" },
      { ...ready(8), possible }, { ...ready(9), suggestedLocationSource: "suggested" },
      { ...ready(10), adoption: "place", suggestedLocationId: "zone" },
    ]), {});
    expect(batches.map(b => b.status)).toEqual(["match", "ready"]);
    expect(batches.flatMap(b => b.devices.map(row => row.deviceId))).toEqual(["device2", "device1"]);
    expect(check.map(row => row.deviceId)).toEqual(["device10", "device3"]);
    expect(place.map(row => row.deviceId)).toEqual(["device4"]);
    const suggested = [...adoptionPicks(batches[0]!, {}).values()][0]!;
    expect(suggested.guided).toBe("match");
    expect(suggested.matchChoice).toBeUndefined();
  });
  it("offers only ready types across distinct rooms in the saved area scope, even with repeated room names", () => {
    const upper = (i: number): BrowserDevice => ({ ...ready(i), suggestedLocationId: "upper-room" });
    const below: BrowserDevice[] = [ready(1), ready(2), ready(3), ready(4), ready(5)];
    const above: BrowserDevice[] = [upper(6), upper(7), upper(8),
      { ...upper(9), adoption: "match", possible: { id: "unit", name: "Existing", room: "Room" } },
      { ...upper(10), adoption: "check" }, { ...upper(11), adoption: "place", suggestedLocationId: null },
      { ...upper(12), ignored: true }, { ...upper(13), entryType: "service" },
      { ...upper(14), owners: [{ id: "unit", name: "Existing", wholeDevice: false }] }];
    const outside = { ...ready(15), suggestedLocationId: "elsewhere" };
    const groups = [...floor(below), { floorId: "upper", floorName: "Upstairs", areas: [
      { areaId: "landing", areaName: "Hall", devices: above },
      { areaId: "other", areaName: "Other", devices: [outside] },
    ] }];
    const entities = Object.fromEntries([...below, ...above, outside].map((row, i) => {
      const domain = [0, 5].includes(i) ? "sensor" : [1, 6].includes(i) ? "cover" : "light";
      return [row.deviceId, [{ ...reading(domain, row.deviceId), liveness: "live" as const }]];
    }));
    const scope = new Map([["hall", "room"], ["landing", "upper-room"]]);
    const { batches, check, place } = adoptionGroups(groups, entities, scope);
    const options = acrossRoomGroups([...batches, ...batches]);
    expect(options.map(row => [row.type, row.count])).toEqual([["Lighting", 4], ["Sensors", 2]]);
    expect(options[0]!.rooms.map(room => [room.id, room.area, room.devices.map(d => d.deviceId)])).toEqual([
      ["room", "Downstairs · Hall", ["device3", "device4", "device5"]],
      ["upper-room", "Upstairs · Hall", ["device8"]],
    ]);
    expect(check.map(d => d.deviceId)).toEqual(["device10"]);
    expect(place).toEqual([]);
    expect(batches.find(batch => batch.status === "match")?.devices.map(d => d.deviceId)).toEqual(["device9"]);
    // A remap cannot silently move an earlier choice to a different room.
    scope.set("landing", "another-room");
    expect(acrossRoomGroups(adoptionGroups(groups, entities, scope).batches)).toEqual([]);
    expect(acrossRoomGroups(adoptionGroups(groups, entities).batches)[0]?.count).toBe(5);
  });
  it("rejoins split room batches for one guided review and keeps exact receipts across an interrupted save", async () => {
    const downstairs = Array.from({ length: 51 }, (_, i) => ready(i));
    const devices = [...downstairs, { ...ready(51), suggestedLocationId: "other" }];
    const entities = Object.fromEntries(devices.map(row => [row.deviceId,
      [{ ...reading("light", row.deviceId), liveness: "live" as const }]]));
    expect(acrossRoomGroups(adoptionGroups(floor(downstairs), entities).batches)).toEqual([]);
    const [group] = acrossRoomGroups(adoptionGroups(floor(devices), entities).batches);
    expect(group?.count).toBe(52);
    const selected = adoptionPicks({ status: "ready", devices: group!.rooms.flatMap(room => room.devices) }, entities);
    const chunks = importChunks("owner", [...selected.values()], "across");
    expect(chunks.map(chunk => chunk.rows.length)).toEqual([50, 2]);
    const rows = chunks.flatMap(chunk => chunk.input.devices);
    expect(rows.every(row => row.guided === "ready" && row.category === "electrical" && !row.entities.length)).toBe(true);
    expect(rows.filter(row => row.mappedLocationId === "room")).toHaveLength(51);
    const first = await saveChunks(chunks, async input => {
      if (input === chunks[1]!.input) throw new Error("Lost reply");
      return { ok: true, data: { createdCount: 50, skipped: [] } };
    }, () => {});
    expect(first.uncertain).toEqual([chunks[1]]);
    const stale = chunks[1]!.rows[1]!.device;
    const result = await saveChunks(first.uncertain!, async () => ({ ok: true, data: {
      createdCount: 1, skipped: [{ deviceId: stale.deviceId, reason: "ha_import_changed" }],
    } }), () => {}, first);
    expect(result.remaining).toMatchObject([{ device: { deviceId: stale.deviceId }, changed: true }]);
    expect(result.confirmed?.map(row => row.requestId)).toEqual(["bulk-across-0", "bulk-across-1"]);
    const saved = new Set(result.confirmed?.flatMap(receipt => receipt.devices.map(d => d.deviceId)));
    expect(saved.size).toBe(51);
    expect(saved.has(stale.deviceId)).toBe(false);
  });
  it("keeps a failed room check separate from changes to the device and retries only unresolved devices", async () => {
    const devices = [1, 2].map(n => ({ ...ready(n), adoption: "place" as const, suggestedLocationSource: null, suggestedLocationId: null }));
    const first = adoptionPicks({ devices, status: "place" }, {});
    const placement = { value: "new-room", reviewKey: "r1" };
    const rows = [...first.values()].map(item => ({ ...item, category: "hvac" as const, placement }));
    const chunks = importChunks("owner", rows, "first");
    const action = async () => ({ ok: true as const, data: { createdCount: 1,
      skipped: [{ deviceId: "device1", reason: "ha_import_room_conflict" }] } });
    const summary = await saveChunks(chunks, action, () => {});
    expect(chunks[0]?.input.devices[0]).toMatchObject({ guided: "place", placement, mappedLocationId: null });
    expect(summary.remaining).toEqual([{ ...rows[0], roomConflict: true }]);
    const retry = importChunks("owner", summary.remaining.map(row => ({ ...row, roomConflict: false,
      placement: { value: "another", reviewKey: "r2" } })), "second");
    const saved = await saveChunks(retry, async () => ({ ok: true, data: { createdCount: 1, skipped: [] } }), () => {}, summary);
    expect(saved.confirmed?.map(item => item.devices.map(d => d.deviceId))).toEqual([["device2"], ["device1"]]);
    expect(saved.created).toBe(2);
  });
});

describe("Home Assistant reading payloads", () => {
  const reading = {
    registryId: "registry-meter", entityId: "sensor.meter_power", domain: "sensor",
    name: "Panel power", deviceClass: "power", unitOfMeasurement: "W", entityCategory: null,
    state: "123.4", liveness: "live" as const,
  };
  const flags = {
    originalName: "Power", disabledBy: null, hiddenBy: null, linkedAssetName: null, linkedAssetIds: [],
  };
  const cached: RegistryEntityRow = {
    ...reading, ...flags, linkedAssetId: null, platform: "demo", uniqueId: "private-id", areaId: "hall",
    liveState: "123.4", stateLastUpdatedMs: 1,
  };

  it("omits empty flags, unused names and registry internals from a normal reading", () => {
    const compact = browserEntity(cached, false);
    expect(compact).toStrictEqual(reading);
    // Measure the raw JSON of the previous and current props, before transport compression.
    const previous = Buffer.byteLength(JSON.stringify({ ...reading, ...flags, ignored: false }));
    expect(previous - Buffer.byteLength(JSON.stringify(compact))).toBeGreaterThanOrEqual(110);
    expect(browserEntity({ ...cached, name: null, state: null, liveness: null }, false))
      .toEqual({ ...reading, name: "Power", state: null, liveness: null });
  });

  it("preserves shared owners, restrictions and battery conflicts without changing the reviewed role", () => {
    const battery = { ...cached, registryId: "old-charge", entityId: "sensor.old_charge",
      name: null, originalName: "Charge", deviceClass: "battery",
      unitOfMeasurement: "%", state: "unavailable", liveness: "unavailable" as const };
    const hidden = browserEntity({ ...battery, batteryConflict: true, disabledBy: "user", hiddenBy: "integration",
      linkedAssetId: "first", linkedAssetIds: ["first", "second"], linkedAssetName: "Hall, Garage" }, true);
    expect(hidden).toMatchObject({ name: "Charge", state: "unavailable", liveness: "unavailable", ignored: true,
      disabledBy: "user", hiddenBy: "integration", linkedAssetIds: ["first", "second"], linkedAssetName: "Hall, Garage" });
    expect(isBatteryPercentage(hidden)).toBe(false);
    const visible = browserEntity({ ...battery, registryId: "charge", entityId: "sensor.charge",
      state: "unknown", liveness: "unknown" }, false);
    expect(visible.state).toBe("unknown");
    expect(isBatteryPercentage(visible)).toBe(true);
    const row = pick(1);
    expect(deviceReference(row.device, [hidden, visible])).toBe("sensor.charge");
    const choice = chooseReading(row, visible, "battery_level");
    expect(importChunks("owner", [choice], "run")[0]!.input.devices[0]).toMatchObject({
      deviceKey: "key1", entities: [{ registryId: "charge", role: "battery_level" }],
    });
  });
});

describe("reviewing Home Assistant devices", () => {
  it("adds rows in floor and area order, keeping counts, duplicate hints and bulk targets beyond the first batch", () => {
    const size = DEVICE_LIST_STEP;
    const devices = Array.from({ length: 3 * size + 1 }, (_, index) => ({
      ...pick(index).device, name: index === size ? "Unit 0" : "Unit " + index,
      linkedAssetId: index === size + 1 ? "owner" : null, ignored: index === size + 2,
    }));
    const groups = [
      { floorId: "lower", floorName: "Lower", areas: [
        { areaId: "hall", areaName: "Hall", devices: devices.slice(0, 3) },
        { areaId: "west", areaName: "West", devices: devices.slice(3, 2 * size) },
      ] },
      { floorId: "upper", floorName: "Upper", areas: [
        { areaId: null, areaName: "No area", devices: devices.slice(2 * size) },
      ] },
    ];
    const filtered = filterDevices(groups, new Set(["owner"]), "all");
    const all = filtered.results;
    const rows = (limit: number) => shownDeviceGroups(all, limit).flatMap(floor =>
      floor.areas.flatMap(area => area.devices));
    const first = shownDeviceGroups(all, size);
    expect(first).toHaveLength(1);
    expect(first[0]?.areas.map(area => [area.areaName, area.devices.length, area.total]))
      .toEqual([["Hall", 3, 3], ["West", size - 3, 2 * size - 3]]);
    expect(first[0]?.areas[1]?.available).toEqual(devices.slice(3, 2 * size)
      .filter(device => !device.linkedAssetId && !device.ignored));
    expect(filtered.counts).toEqual({ all: devices.length, available: devices.length - 2, linked: 1, possible: 0 });
    expect(duplicateNames(rows(devices.length))(devices[0]!)).toBe(true);
    expect(duplicateNames(rows(size))(devices[0]!)).toBe(false);
    expect(shownDeviceGroups(all, size * 2)).toHaveLength(1);
    for (const limit of [size, size * 2, size * 3, devices.length, size * 4]) {
      expect(rows(limit)).toEqual(devices.slice(0, limit));
    }
    expect(all[0]?.areas[1]?.devices).toEqual(devices.slice(3, 2 * size));
    expect(shownDeviceGroups([], size)).toEqual([]);
  });

  it("counts candidates separately and keeps room, link and availability filters independent", () => {
    const unit = { ...pick(1).device, linkedAssetId: null };
    const suggestion = { ...unit, possible: { id: "owner", name: "Pump", room: "Hall" } };
    const linked = { ...unit, deviceId: "linked", linkedAssetId: "owner" };
    const ignored = { ...unit, deviceId: "ignored", ignored: true };
    const service = { ...unit, deviceId: "virtual", entryType: "service" };
    const groups = [{ floorId: null, floorName: "No floor", areas: [
      { areaId: "west", areaName: "Hall", devices: [suggestion, linked, ignored] },
      { areaId: null, areaName: "No area", devices: [service] },
    ] }];
    const targets = new Set(["owner"]);
    const all = filterDevices(groups, targets, "all");
    expect(all.counts).toEqual({ all: 4, available: 2, possible: 1, linked: 1 });
    const hall = all.options[1]!;
    const matches = filterDevices(groups, targets, "possible", hall);
    expect(matches.counts).toEqual({ all: 3, available: 1, possible: 1, linked: 1 });
    expect(matches.results[0]?.areas[0]?.devices).toEqual([suggestion]);
    expect(filterDevices(groups, targets, "linked").results[0]?.areas[0]?.available).toEqual([]);
    expect(filterDevices(groups, targets, "available", undefined, "elsewhere").counts)
      .toEqual({ all: 3, available: 1, possible: 0, linked: 1 });
    expect(filterDevices(groups, new Set(), "possible").results).toEqual([]);
    expect(matches.options).toEqual([{ value: "all", label: "All areas" }, { ...hall, hint: "1 possible match" }]);
    expect(filterDevices([], targets, "all", hall).options).toContainEqual({ ...hall, hint: "No matches" });
    expect(groups[0]?.areas[0]?.devices).toEqual([suggestion, linked, ignored]);
  });

  it("uses the reviewed category and only explicit readings even when names repeat", () => {
    const row = pick(1);
    const first = reading("light", "a"), second = reading("light", "b");
    expect(suggestedCategory(row.device, [first])).toBe("electrical");
    const one = chooseReading(row, first, "primary");
    const two = chooseReading(one, second, "primary");
    expect(two.readings.map(entry => entry.address)).toEqual(["light.b"]);
    expect(chooseReading(two, second, null).readings).toEqual([]);
    const [part] = importChunks("owner", [two, pick(2)], "run");
    expect(part!.input.devices).toEqual([
      { deviceId: "device1", deviceKey: "key1", category: "electrical", mappedLocationId: "room",
        entities: [{ registryId: "b", role: "primary" }] },
      { deviceId: "device2", deviceKey: "key2", category: "electrical", mappedLocationId: "room", entities: [] },
    ]);
  });

  it("distinguishes hidden selections from changed hardware and ignores unconfirmed locations", () => {
    const row = pick(1);
    expect(needsReview(row, undefined)).toBe(false);
    expect(needsReview(row, { ...row.device, reviewKey: "other" })).toBe(true);
    expect(needsReview(row, { ...row.device, suggestedLocationSource: "suggested" })).toBe(true);
    expect(needsReview(row, { ...row.device, ignored: true })).toBe(true);
    const service = { ...row.device, entryType: "service" };
    expect(confirmedRoom(service)).toBeNull();
    expect(suggestedCategory(service, [reading("light", "a")])).toBe("software");
    expect(suggestedCategory(row.device, [reading("light", "a"), reading("fan", "b")])).toBe("appliance");
    expect(suggestedCategory(row.device, [{ ...reading("climate", "c"), ignored: true }])).toBe("appliance");
  });

  it("confirms only the interrupted chunk before starting later ones, without counting a changed device twice", async () => {
    const chunks = importChunks("owner", Array.from({ length: 102 }, (_, i) => pick(i)), "example-run");
    const keys: string[] = [];
    const first = await saveChunks(chunks, async input => {
      keys.push(input.idempotencyKey);
      if (keys.length > 1) throw new Error("response interrupted");
      return { ok: true, data: { createdCount: 48, skipped: [
        { deviceId: "device0", reason: "ha_import_changed" },
        { deviceId: "device1", reason: "already_linked" },
      ] } };
    }, () => {});
    expect(first.remaining).toHaveLength(53);
    expect(first.remaining[0]?.changed).toBe(true);
    expect(first.uncertain).toHaveLength(2);
    expect(first.confirmed).toHaveLength(1);
    expect(first.confirmed?.[0]?.devices).toHaveLength(48);
    const again = await saveChunks(first.uncertain!, async input => {
      keys.push(input.idempotencyKey);
      return { ok: true, data: { createdCount: input.devices.length, skipped: [] } };
    }, () => {}, first);
    expect(keys).toEqual(["bulk-example-run-0", "bulk-example-run-1", "bulk-example-run-1", "bulk-example-run-2"]);
    expect(again.created).toBe(100);
    expect(again.remaining).toEqual([{ ...pick(0), changed: true }]);
    expect(again.skipped).toEqual([{ device: pick(1).device, reason: "already_linked" }]);
    expect(again.uncertain).toBeUndefined();
    expect(again.confirmed?.map(row => row.requestId)).toEqual([
      "bulk-example-run-0", "bulk-example-run-1", "bulk-example-run-2",
    ]);
    expect(again.confirmed?.flatMap(row => row.devices.map(device => device.deviceId)))
      .toEqual(Array.from({ length: 100 }, (_, i) => `device${i + 2}`));
    expect(first.confirmed).toHaveLength(1);
  });

  it("carries confirmed links and additions through an edited retry without relisting changed or skipped devices", async () => {
    const rows = [
      { ...pick(1), reference: "light.a" }, { ...pick(2), matchChoice: "existing" as const, reference: "light.b" },
      pick(3), pick(4),
    ];
    const first = await saveChunks(importChunks("owner", rows, "first"), async () => ({
      ok: true, data: { createdCount: 1, linkedCount: 1, skipped: [
        { deviceId: "device3", reason: "ha_import_changed" }, { deviceId: "device4", reason: "ignored" },
      ] },
    }), () => {});
    expect(first.confirmed).toEqual([{ requestId: "bulk-first-0", devices: [
      { deviceId: "device1", reference: "light.a" }, { deviceId: "device2", reference: "light.b" },
    ] }]);
    expect(first.remaining).toEqual([{ ...pick(3), changed: true }]);
    const retry = importChunks("owner", [pick(3)], "edited");
    const saved = await saveChunks(retry, async () => ({ ok: true, data: { createdCount: 1, skipped: [] } }), () => {}, first);
    expect(saved).toEqual({
      created: 2, linked: 1, skipped: [{ device: pick(4).device, reason: "ignored" }], remaining: [],
      confirmed: [first.confirmed![0], { requestId: "bulk-edited-0", devices: [
        { deviceId: "device3", reference: "Device …device3" },
      ] }],
    });
    const replay = await saveChunks(retry, async () => ({ ok: true, data: { createdCount: 1, skipped: [] } }), () => {}, saved);
    expect(replay).toEqual(saved);
  });

  it("withholds follow-up keys for skipped-only batches and inconsistent successful counts", async () => {
    const chunks = importChunks("owner", [pick(1), pick(2)], "run");
    const allSkipped = await saveChunks(chunks, async () => ({ ok: true, data: {
      createdCount: 0, skipped: [{ deviceId: "device1", reason: "ignored" }, { deviceId: "device2", reason: "already_linked" }],
    } }), () => {});
    expect(allSkipped.confirmed).toBeUndefined();
    const mismatch = await saveChunks(chunks, async () => ({ ok: true, data: { createdCount: 1, skipped: [] } }), () => {});
    expect(mismatch.created).toBe(1);
    expect(mismatch.confirmed).toBeUndefined();
  });

  it("keeps all uncommitted choices editable after a definite refusal", async () => {
    const rows = [chooseReading(pick(1), reading("sensor", "selected"), "power"), pick(2)];
    const outcome = await saveChunks(importChunks("owner", rows, "run"), async () =>
      ({ ok: false, error: "entity_device_mismatch" }), () => {});
    expect(outcome).toEqual({ created: 0, remaining: rows, skipped: [], failure: "entity_device_mismatch" });
  });
});
