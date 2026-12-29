import { describe, expect, it } from "vitest";
import { equipmentRooms, keepEquipmentRooms } from "@/features/assets/coverageRooms";
import { SYSTEM_LOCATION_LIMIT } from "@/features/assets/systemLimits";

const assets = ["up", "down", "down", null, "gone", "manual"].map((coverageRoomId, index) => ({
  value: String(index), coverageRoomId,
}));
const places = ["down", "up", "manual"].map(value => ({ value, hint: value, label: "Hall" }));
const draft = { memberAssetIds: assets.map(asset => asset.value), locationIds: ["manual"] };

describe("suggest equipment rooms for coverage", () => {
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
