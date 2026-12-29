import { expect, it } from "vitest";
import { adoptionPicks } from "@/app/(app)/settings/home-assistant/adoptionGroups";
import { DEVICE_LIST_STEP, filterDevices, shownDeviceGroups } from "@/app/(app)/settings/home-assistant/deviceFilters";
import { importChunks, needsReview, saveChunks } from "@/app/(app)/settings/home-assistant/importBatch";
import type { BrowserDevice, BrowserEntity } from "@/app/(app)/settings/home-assistant/RegistryBrowser";
import { reviewLimit, scopedAdoption, scopedKind } from "@/app/(app)/settings/home-assistant/scopedAdoptionGroups";

const targets = new Set(["existing"]);
const possible = { id: "existing", name: "Unit", room: "Study", roomId: "north" };

function device(deviceId: string, patch: Partial<BrowserDevice> = {}): BrowserDevice {
  return {
    deviceId, adoption: "ready", name: deviceId, nameByUser: null, manufacturer: null, model: null, areaName: "Office",
    entryType: null, entityCount: 1, visibleEntityCount: 1, liveEntityCount: 1, deadEntityCount: 0,
    livenessUnmeasured: false, linkedAssetId: null, linkedAssetName: null, owners: [], reviewKey: deviceId,
    matchedReading: null, matchedReadingRegistryId: null,
    suggestedLocationId: "north", suggestedLocationName: "Study", suggestedLocationSource: "confirmed", ...patch,
  };
}

function reading(domain: string): BrowserEntity {
  return {
    registryId: "id-" + domain, entityId: domain + ".unit", name: null, domain,
    deviceClass: null, unitOfMeasurement: null, entityCategory: null, state: "on", liveness: "live",
  };
}

it("reviews all matching types in the filtered area before limiting rendered rows", () => {
  const devices = Array.from({ length: DEVICE_LIST_STEP + 3 }, (_, i) => device(String(i)));
  const last = devices.at(-1)!;
  const { results } = filterDevices([{ floorId: "f", floorName: "Floor", areas: [
    { areaId: "a", areaName: "Office", devices: [...devices, device("linked", { linkedAssetId: "existing" })] },
    { areaId: "b", areaName: "Office", devices: [device("different-area")] },
  ] }], targets, "available", { value: "area-a", label: "Office" });
  expect(shownDeviceGroups(results, DEVICE_LIST_STEP)[0]!.areas[0]!.devices).toHaveLength(DEVICE_LIST_STEP);
  const groups = scopedAdoption(results.flatMap(floor => floor.areas.flatMap(area => area.devices)), targets);
  expect(groups.ready).toEqual(devices);
  const picks = adoptionPicks({ devices: groups.ready, status: "ready" }, {
    "0": [reading("light")], [last.deviceId]: [reading("climate")],
  });
  const chunks = importChunks("owner", [...picks.values()], "request");
  expect(chunks).toHaveLength(2);
  const rows = chunks.flatMap(chunk => chunk.input.devices);
  expect(rows.every(row => row.guided === "ready" && row.mappedLocationId === "north" && !row.entities.length)).toBe(true);
  expect(rows[0]?.category).toBe("electrical");
  expect(rows.at(-1)?.category).toBe("hvac");
});

it("keeps decisions separate, never upgrading a server check or a missing target", () => {
  const match = device("possible", { adoption: "match", possible });
  const groups = scopedAdoption([
    match, device("ambiguous", { adoption: "check" }), device("no-evidence", { adoption: undefined }),
    device("ignored", { ignored: true }), device("service", { entryType: "service" }),
    device("owned", { owners: [{ id: "u", name: "Unit", wholeDevice: false }] }),
    device("unconfirmed", { suggestedLocationSource: "suggested" }), device("conflict", { possible }),
    device("no-match", { adoption: "match" }),
  ], targets);
  expect(groups).toEqual({ match: [match], ready: [], check: 1, place: [] });
  const picks = adoptionPicks({ devices: groups.match, status: "match" }, {});
  expect(picks.get("possible")?.guided).toBe("match");
  expect(picks.get("possible")?.matchChoice).toBeUndefined();
  expect(scopedKind(match, new Set(), "north")).toBe("check");
  expect(scopedKind({ ...match, possible: { ...possible, roomId: "south" } }, targets, "north")).toBe("check");
});

it("uses the destination identity across refreshes even if both confirmed rooms share a label", () => {
  const original = device("fan");
  const moved = { ...original, suggestedLocationId: "south" };
  const picks = adoptionPicks({ devices: [original], status: "ready" }, {});
  expect(needsReview(picks.get("fan")!, moved)).toBe(true);
  expect(scopedKind(moved, targets, "north")).toBeUndefined();
  expect(scopedKind(moved, targets, "south")).toBe("ready");
  const otherMatch = device("possible", {
    adoption: "match", suggestedLocationId: "south", possible: { ...possible, roomId: "south" },
  });
  expect(scopedAdoption([original, otherMatch], targets, "north")).toEqual({
    ready: [original], match: [], check: 0, place: [],
  });
});

it("keeps the reviewed destination on every chunk and on the exact interrupted request", async () => {
  const devices = Array.from({ length: 51 }, (_, i) => device(String(i)));
  const picks = [...adoptionPicks({ devices, status: "ready" }, {}).values()];
  const reviewedDestination = { value: "north", reviewKey: "a".repeat(64) };
  const chunks = importChunks("owner", picks, "destination", reviewedDestination);
  expect(chunks.map(chunk => chunk.input.reviewedDestination)).toEqual([reviewedDestination, reviewedDestination]);
  expect(importChunks("owner", picks, "global")[0]!.input).not.toHaveProperty("reviewedDestination");
  let lost: unknown;
  const first = await saveChunks(chunks, async input => {
    if (input.devices.length === 1) {
      lost = input;
      throw new Error("Lost response");
    }
    return { ok: true, data: { createdCount: input.devices.length, skipped: [] } };
  }, () => {});
  const replay = await saveChunks(first.uncertain!, async input => {
    expect(input).toEqual(lost);
    expect(input.reviewedDestination).toEqual(reviewedDestination);
    return { ok: true, data: { createdCount: 1, skipped: [] } };
  }, () => {}, first);
  expect(replay.created).toBe(51);
  expect(replay.remaining).toEqual([]);
});

it("uses the explicit one-time room only on eligible unplaced rows, never a confirmed zone", () => {
  const placement = { value: "north", reviewKey: "current-room" };
  const unplaced = device("lamp", { adoption: "place", suggestedLocationSource: "suggested", suggestedLocationId: "south" });
  const zone = device("zone", { adoption: "place", suggestedLocationId: "zone" });
  const rows = scopedAdoption([unplaced, zone, device("fan")], targets, "north");
  expect(rows.place).toEqual([unplaced]);
  expect(scopedKind(zone, targets)).toBe("check");
  const picks = adoptionPicks({ devices: rows.place, status: "place", placement }, {});
  expect(importChunks("owner", [...picks.values()], "id")[0]?.input.devices).toEqual([
    expect.objectContaining({ deviceId: "lamp", guided: "place", mappedLocationId: null, placement, entities: [] }),
  ]);
  expect(adoptionPicks({ devices: rows.ready, status: "ready", placement }, {}).get("fan")?.placement).toBeUndefined();
  expect(adoptionPicks({ devices: rows.place, status: "place" }, {}).get("lamp")?.placement).toBeUndefined();
  expect(reviewLimit("place")).toBe(50);
  expect(reviewLimit("ready")).toBeGreaterThan(DEVICE_LIST_STEP);
});
