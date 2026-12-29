import { describe, expect, it } from "vitest";
import { directoryRooms, equipmentRooms, keepEquipmentRooms } from "@/features/assets/coverageRooms";
import { SYSTEM_LOCATION_LIMIT } from "@/features/assets/systemLimits";

const assets = ["up", "down", "down", null, "gone", "manual"].map((coverageRoomId, index) => ({
  value: String(index), coverageRoomId,
}));
const places = ["down", "up", "manual"].map(value => ({ value, hint: value, label: "Hall" }));
const draft = { memberAssetIds: assets.map(asset => asset.value), locationIds: ["manual"] };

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
