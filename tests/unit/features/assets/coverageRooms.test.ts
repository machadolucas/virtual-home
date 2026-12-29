import { describe, expect, it } from "vitest";
import { directoryRooms, equipmentRooms, keepEquipmentRooms, systemRemovals } from "@/features/assets/coverageRooms";
import { SYSTEM_LOCATION_LIMIT, SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";

const assets = ["up", "down", "down", null, "gone", "manual"].map((coverageRoomId, index) => ({
  value: String(index), coverageRoomId,
}));
const places = ["down", "up", "manual"].map(value => ({ value, hint: value, label: "Hall" }));
const draft = { memberAssetIds: assets.map(asset => asset.value), locationIds: ["manual"] };

describe("undo removals from a saved system", () => {
  it("counts removed IDs even after equally many additions and restores only the missing choices", () => {
    const saved = { memberAssetIds: ["0", "1", "2"], locationIds: ["up", "down", "manual"] };
    const selection = { memberAssetIds: ["1", "3", "4"], locationIds: ["new", "other"] };
    // The user explicitly added a previously saved room again via the shortcut.
    const current = { ...selection, ...equipmentRooms(selection, assets, places).selection };
    const result = systemRemovals(saved, current);
    expect(result).toMatchObject({ units: 2, places: 2 });
    const restored = result!.restored!;
    expect(restored).toEqual({
      memberAssetIds: ["1", "3", "4", "0", "2"],
      locationIds: ["new", "other", "down", "up", "manual"],
      coverageSources: [{ assetId: "1", locationId: "down" }],
    });
    expect(systemRemovals(saved, restored)).toBeNull();
    // Only the explicit shortcut still follows its member. Restoring unit 0
    // and its saved room together does not make that room depend on unit 0.
    expect(keepEquipmentRooms(restored, []).locationIds).toEqual(["new", "other", "up", "manual"]);
  });

  it("never drops additions to make room, and allows undo exactly at both limits", () => {
    const members = Array.from({ length: SYSTEM_MEMBER_LIMIT }, (_, i) => String(i));
    const locations = Array.from({ length: SYSTEM_LOCATION_LIMIT }, (_, i) => String(i));
    const saved = { memberAssetIds: ["original"], locationIds: ["first", "second"] };
    const current = { memberAssetIds: members, locationIds: locations };
    expect(systemRemovals(saved, current)).toEqual({
      units: 1, places: 2, excessUnits: 1, excessPlaces: 2, restored: null,
    });
    const restored = systemRemovals(saved, {
      memberAssetIds: members.slice(1), locationIds: locations.slice(2),
    })!.restored!;
    expect(restored.memberAssetIds).toHaveLength(SYSTEM_MEMBER_LIMIT);
    expect(restored.locationIds).toHaveLength(SYSTEM_LOCATION_LIMIT);
    expect(systemRemovals(saved, restored)).toBeNull();
  });
});

describe("suggest equipment rooms for coverage", () => {
  it("uses only verified rooms in the reviewed directory selection and keeps every source", () => {
    const upper = { locationId: "up", locationPath: "Upper · Hall", canCoverRoom: true };
    const lower = { locationId: "down", locationPath: "Lower · Hall", canCoverRoom: true };
    const selected = [
      { id: "ceiling", ...upper }, { id: "hidden", ...lower }, { id: "switch", ...upper },
      { id: "zone", locationId: "out", locationPath: "Outside" },
      { id: "other", locationId: null, locationPath: null },
    ];
    expect(directoryRooms(selected)).toEqual({
      labels: ["Upper · Hall", "Lower · Hall"], tooMany: false,
      selection: {
        locationIds: ["up", "down"],
        coverageSources: [
          { assetId: "ceiling", locationId: "up" },
          { assetId: "hidden", locationId: "down" },
          { assetId: "switch", locationId: "up" },
        ],
      },
    });
    expect(directoryRooms(selected.slice(3)).labels).toEqual([]);
    expect(directoryRooms(selected.slice(0, 1)).labels).toEqual(["Upper · Hall"]);
  });

  it("never truncates the directory room suggestion at the coverage limit", () => {
    const many = Array.from({ length: SYSTEM_LOCATION_LIMIT + 1 }, (_, index) => ({
      id: String(index), canCoverRoom: true, locationId: "room-" + index, locationPath: "Room " + index,
    }));
    expect(directoryRooms(many).tooMany).toBe(true);
    expect(directoryRooms(many.slice(1)).tooMany).toBe(false);
  });

  it("uses verified IDs and counts each missing room once, retaining all evidence", () => {
    const plan = equipmentRooms(draft, assets, places);
    expect(plan.labels).toEqual(["Hall · down", "Hall · up"]);
    expect(plan.selection.locationIds).toEqual(["manual", "up", "down"]);
    expect(plan.selection.coverageSources).toHaveLength(3);
    expect(equipmentRooms({ ...draft, ...plan.selection }, assets, places).labels).toEqual([]);
    expect(equipmentRooms({ ...draft, memberAssetIds: ["0"] }, assets, places).labels).toEqual(["Hall · up"]);
  });

  it("keeps a shared room until the last source is removed, with undo limited to the shortcut", () => {
    const added = { ...draft, ...equipmentRooms(draft, assets, places).selection };
    const one = keepEquipmentRooms(added, ["1"]);
    expect(one.locationIds).toEqual(["manual", "down"]);
    expect(one.coverageSources).toEqual([{ assetId: "1", locationId: "down" }]);
    expect(keepEquipmentRooms(one, []).locationIds).toEqual(["manual"]);
    expect(keepEquipmentRooms(added, draft.memberAssetIds, true)).toEqual({ ...draft, coverageSources: [] });
  });

  it("reports all added places together when the limit would be exceeded", () => {
    const locationIds = Array.from({ length: SYSTEM_LOCATION_LIMIT - 1 }, (_, index) => String(index));
    const plan = equipmentRooms({ ...draft, locationIds }, assets, places);
    expect(plan.tooMany).toBe(true);
    expect(plan.labels).toHaveLength(3);
    expect(equipmentRooms({ ...draft, locationIds: locationIds.slice(2) }, assets, places).tooMany).toBe(false);
  });
});
