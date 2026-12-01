import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeTx, type DbHandle } from "@/db/client";
import { asset, assetPlacement, householdSetting, location, modelNode, modelRevision } from "@/db/schema";
import { equipmentHouseDestinations, legacyEquipmentHouseHref } from "@/server/queries/equipmentHouse";
import { testDb } from "../helpers/db";
vi.mock("server-only", () => ({}));

let handle: DbHandle;
const ids = ["placed", "room-only", "old-model", "old-revision", "unlocated", "partial", "pending", "secondary", "unmapped", "virtual", "retired", "legacy-room", "both-rooms"];

beforeEach(() => {
  handle = testDb();
  writeTx(handle.db, tx => {
    const audit = { createdAtMs: 1, updatedAtMs: 1 };
    const revision = { schemaVersion: "1.0", generatedAtMs: 1, importedAtMs: 1, coordinateSystemJson: "{}", nodeCount: 1 };
    tx.insert(modelRevision).values([
      { ...revision, id: "rev", modelId: "fixture", contentHash: "new", status: "current" },
      { ...revision, id: "previous", modelId: "fixture", contentHash: "previous", status: "superseded" },
      { ...revision, id: "other", modelId: "other-model", contentHash: "other", status: "current" },
    ]).run();
    tx.update(householdSetting).set({ currentModelRevisionId: "rev", currentModelId: "fixture" }).where(eq(householdSetting.id, "household")).run();
    tx.insert(modelNode).values({ id: "room-node", revisionId: "rev", nodeId: "r-l-a", kind: "room", name: "Workshop" }).run();
    tx.insert(modelNode).values({ id: "room-node-b", revisionId: "rev", nodeId: "r-l-b", kind: "room", name: "Garage" }).run();
    tx.insert(location).values([
      { id: "site", kind: "property", slug: "fixture-site", name: "Site", ...audit },
      { id: "room", parentId: "site", kind: "room", slug: "fixture-room", name: "Workshop", modelNodeId: "r-l-a", modelRevisionId: "rev", ...audit },
      { id: "unstamped", parentId: "site", kind: "room", slug: "unknown", name: "Workshop", modelNodeId: "r-l-a", ...audit },
    ]).run();
    for (const id of ids) {
      tx.insert(asset).values({ id, name: id, category: "other", status: id === "retired" ? "retired" : "installed", isVirtual: id === "virtual",
        locationId: id === "unmapped" ? "unstamped" : ["placed", "unlocated", "secondary", "legacy-room"].includes(id) ? null : "room", ...audit }).run();
    }
    for (const id of ["placed", "old-model", "old-revision", "partial", "pending", "secondary", "virtual", "retired", "legacy-room", "both-rooms"]) {
      const recordedRoom = id === "legacy-room" || id === "both-rooms";
      tx.insert(assetPlacement).values({ id: `pin-${id}`, assetId: id, modelRevisionId: id === "old-model" ? "other" : id === "old-revision" ? "previous" : "rev",
        modelNodeId: recordedRoom ? "r-l-b" : "r-l-a", posX: recordedRoom ? null : 0, posY: recordedRoom ? null : 1, posZ: id === "partial" || recordedRoom ? null : 3, needsReconciliation: id === "pending",
        placementKind: id === "secondary" ? "shutoff" : "body", ...audit }).run();
    }
  });
});
afterEach(() => handle.close());

describe("equipment and compatible supply map destinations", () => {
  it("uses a current physical placement even without a text location, or names the verified assigned room", () => {
    const places = equipmentHouseDestinations(handle.db, ids);
    expect(places.get("placed")).toEqual({ href: "/house?sel=equipment:pin-placed", selection: { kind: "equipment", id: "pin-placed" }, label: "Locate equipment in House" });
    for (const id of ["room-only", "old-model", "old-revision", "partial", "pending", "both-rooms"]) {
      expect(places.get(id)).toEqual({ href: "/house?sel=room:r-l-a", selection: { kind: "room", id: "r-l-a" }, label: "Show room in House · Workshop", recordedRoomLocationId: "room" });
    }
    expect(places.get("legacy-room")).toMatchObject({ href: "/house?sel=room:r-l-b", label: "Show room in House · Garage" });
    for (const id of ["unlocated", "secondary", "unmapped", "virtual", "retired"]) expect(places.has(id)).toBe(false);
  });

  it("restores old shared equipment links and falls back to the record when the map cannot locate it", () => {
    expect(legacyEquipmentHouseHref(handle.db, "asset:placed")).toBe("/house?sel=equipment:pin-placed");
    expect(legacyEquipmentHouseHref(handle.db, "asset:old-model")).toBe("/house?sel=room:r-l-a");
    expect(legacyEquipmentHouseHref(handle.db, "asset:unlocated")).toBe("/equipment/unlocated");
    expect(legacyEquipmentHouseHref(handle.db, "asset:/bad")).toBeNull();
    expect(legacyEquipmentHouseHref(handle.db, "equipment:pin-placed")).toBeNull();
    writeTx(handle.db, tx => tx.update(householdSetting).set({ currentModelId: "other-model" }).where(eq(householdSetting.id, "household")).run());
    expect(legacyEquipmentHouseHref(handle.db, "asset:placed")).toBe("/equipment/placed");
  });
});
