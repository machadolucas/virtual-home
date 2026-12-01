import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeTx, type DbHandle } from "@/db/client";
import { asset, assetPlacement, householdSetting, location, modelNode, modelRevision } from "@/db/schema";
import { equipmentHouseDestinations, legacyEquipmentHouseHref } from "@/server/queries/equipmentHouse";
import { listEquipment } from "@/server/queries/assets/list";
import { searchRecords } from "@/server/queries/search";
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
  it("finds equipment by its recorded or mapped room without assigning a location", () => {
    const db = handle.db;
    writeTx(db, tx => {
      tx.insert(location).values({ id: "garage", parentId: "site", kind: "room", slug: "fixture-garage", name: "Garage",
        modelNodeId: "r-l-b", modelRevisionId: "rev", createdAtMs: 1, updatedAtMs: 1 }).run();
      tx.update(asset).set({ locationId: null }).where(inArray(asset.id, ["old-model", "old-revision", "partial", "pending", "retired", "virtual"])).run();
    });
    const options = { nowMs: 2000, batteryThresholdPct: 20, batteryStaleHours: 24 };
    const roomRows = () => listEquipment(db, { ...options, locationIds: ["room"], includeHistoric: true }).groups.flatMap(group => group.rows);
    expect(roomRows().map(row => row.id).sort()).toEqual(["both-rooms", "placed", "room-only"]);
    expect(roomRows().find(row => row.id === "placed")).toMatchObject({ locationId: "room", mappedKind: "room" });
    expect(roomRows().find(row => row.id === "both-rooms")).toMatchObject({ locationId: "room", mappedKind: null });
    const garage = () => listEquipment(db, { ...options, locationIds: ["garage"] }).groups.flatMap(group => group.rows.map(row => row.id));
    expect(garage()).toEqual(["legacy-room"]);
    const hits = (query: string) => searchRecords(db, query, { kind: "equipment" }).flatMap(group => group.hits.map(hit => hit.id));
    expect(hits("Workshop placed")).toEqual(["placed"]);
    expect(hits("Garage")).toEqual(["legacy-room"]);
    expect(db.select({ assigned: asset.locationId }).from(asset).where(eq(asset.id, "placed")).get()?.assigned).toBeNull();
    writeTx(db, tx => tx.update(location).set({ needsReconciliation: true }).where(eq(location.id, "garage")).run());
    expect(garage()).toEqual([]);
    writeTx(db, tx => tx.update(modelNode).set({ kind: "floor" }).where(eq(modelNode.id, "room-node")).run());
    expect(roomRows().map(row => row.id).sort()).toEqual(["both-rooms", "room-only"]);
    expect(hits("Workshop placed")).toEqual([]);
  });

  it("finds a floor-stamped marker by map level without assigning an indoor place", () => {
    const db = handle.db;
    const audit = { createdAtMs: 1, updatedAtMs: 1 };
    writeTx(db, tx => {
      tx.insert(modelNode).values({ id: "level-node", revisionId: "rev", nodeId: "f-main", kind: "floor", name: "Main level" }).run();
      tx.insert(location).values([
        { id: "building", parentId: "site", kind: "building", slug: "fixture-building", name: "Workshop building", ...audit },
        { id: "level", parentId: "building", kind: "floor", slug: "fixture-level", name: "Main level", modelNodeId: "f-main", modelRevisionId: "rev", ...audit },
      ]).run();
      tx.update(asset).set({ locationId: "level" }).where(eq(asset.id, "room-only")).run();
      tx.update(assetPlacement).set({ modelNodeId: "f-main" }).where(inArray(assetPlacement.assetId, ["placed", "legacy-room", "partial"])).run();
      tx.update(asset).set({ locationId: null }).where(eq(asset.id, "partial")).run();
    });
    const options = { nowMs: 2000, batteryThresholdPct: 20, batteryStaleHours: 24 };
    const directory = (ids: string[], buildingScope = false) => listEquipment(db, { ...options, locationIds: ids, buildingScope })
      .groups.flatMap(group => group.rows);
    expect(directory(["level"]).map(row => row.id).sort()).toEqual(["placed", "room-only"]);
    expect(directory(["level"]).find(row => row.id === "placed")).toMatchObject({ mappedKind: "floor", locationPath: "Main level" });
    expect(directory(["building", "level"], true).map(row => row.id)).toEqual(["room-only"]);
    expect(directory(["room"]).map(row => row.id)).not.toContain("placed");
    const hit = searchRecords(db, "Main level placed", { kind: "equipment" }).flatMap(group => group.hits);
    expect(hit).toMatchObject([{ id: "placed", secondary: expect.stringContaining("Map level · Main level") }]);
    writeTx(db, tx => tx.update(location).set({ needsReconciliation: true }).where(eq(location.id, "level")).run());
    expect(directory(["level"]).map(row => row.id)).toEqual(["room-only"]);
  });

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
