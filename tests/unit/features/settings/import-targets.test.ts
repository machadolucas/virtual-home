import { describe, expect, it } from "vitest";
import { rankImportTargets, type ImportTarget } from "@/app/(app)/settings/home-assistant/importTargets";
import { productKey } from "@/domain/productKey";

const device = {
  manufacturer: "MeterCo", model: " X-2 ", entryType: null,
  suggestedLocationId: "room-1", suggestedLocationSource: "confirmed" as const,
  owners: [{ id: "6", wholeDevice: true, name: "Shared" }, { id: "5", wholeDevice: false, name: "Shared" }],
};

function target(value: string, roomId: string, model = "X-2"): ImportTarget {
  return {
    value, label: "Meter", hint: `MeterCo · ${model} · Ref ${value}`, reference: `Ref ${value}`,
    roomId, product: productKey("meterco", model)!, hasBattery: false, primaryKind: null, reviewKey: "key-" + value,
  };
}

describe("choosing equipment for a Home Assistant device", () => {
  it("keeps all owners first, then both clues, the confirmed room, the exact product and every alternative", () => {
    const assets = [
      target("1", "room-2", "X-2a"), target("2", "room-2"), target("3", "room-1", "X-3"),
      target("4", "room-1"), target("5", "room-2", "X-3"), target("6", "room-1"), target("7", "room-1"),
    ];
    const before = structuredClone(assets);
    const ranked = rankImportTargets(assets, device, "room-1");
    expect(ranked.map(row => row.value)).toEqual(["5", "6", "4", "7", "3", "2", "1"]);
    expect(ranked.map(row => row.hint.split(" · ")[0])).toEqual([
      "Linked by a reading", "Already linked", "Same room and model", "Same room and model",
      "Same room", "Same make and model", "MeterCo",
    ]);
    for (const row of ranked) {
      expect(row.hint).toContain(`Ref ${row.value}`);
      expect(row.reviewKey).toBe(`key-${row.value}`);
    }
    expect(assets).toEqual(before);
  });

  it("uses no room guesses, no blank product matches and no conflicting room suggestions", () => {
    const assets = [target("1", "room-2", "X-2a"), target("2", "room-1", "X-3"), target("3", "room-2")];
    const suggested = { ...device, suggestedLocationSource: "suggested" as const };
    expect(rankImportTargets(assets, suggested).map(row => row.value)).toEqual(["3", "1", "2"]);
    expect(rankImportTargets(assets, { ...suggested, manufacturer: "unknown" })).toEqual(assets);
    expect(rankImportTargets(assets, { ...device, entryType: "service" })).toEqual(assets);
    expect(rankImportTargets(assets, device, "other-room")).toEqual(assets);
  });
});
