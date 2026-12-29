import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDbForTests, writeTx, type DbHandle } from "@/db/client";
import { newId } from "@/db/ids";
import {
  asset, assetConsumable, assetPlacement, auditLog, conditionRule, householdSetting, location, maintenanceOccurrence,
  modelNode, modelRevision, part, partCompatibility, serviceBooking, serviceProvider, system, systemAsset,
} from "@/db/schema";
import { saveHouseRooms } from "@/server/actions/assets/roomDifferences";
import { houseGroupCandidates } from "@/server/queries/assets/houseGroups";
import { systemEquipmentOptions } from "@/server/queries/assets/systems";
import { directoryRooms } from "@/features/assets/coverageRooms";
import { equipmentRoomDifferences } from "@/server/queries/assets/roomDifferences";
import { equipmentHouseDestinations, equipmentHouseSymbols, legacyEquipmentHouseHref, systemHouseData } from "@/server/queries/equipmentHouse";
import { listEquipment } from "@/server/queries/assets/list";
import { loadTodayWork } from "@/server/queries/maintenance/today";
import { listSpareOptions } from "@/server/queries/assets/detail";
import { listTrashEquipment } from "@/server/queries/assets/trash";
import { listAssetOptions, readPartDetail } from "@/server/queries/inventory/detail";
import { listSupplies } from "@/server/queries/inventory/list";
import { matchesQuery } from "@/features/inventory/filter";
import { searchRecords } from "@/server/queries/search";
import { seedUser, testDb } from "../helpers/db";
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const login = vi.hoisted(() => ({ id: null as string | null }));
vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {}
  const requireSession = async () => {
    if (!login.id) throw new UnauthorizedError();
    return { user: { id: login.id } };
  };
  return { UnauthorizedError, requireSession, requireFreshSession: requireSession };
});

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

describe("equipment work needing attention", () => {
  const today = "2026-01-02";
  const options = { nowMs: Date.parse("2026-01-01T15:05:00Z"), batteryThresholdPct: 20, batteryStaleHours: 24 };
  const audit = { createdAtMs: 1, updatedAtMs: 1 };
  const task = (id: string, assetId: string, dueDate = today) => ({
    id, assetId, title: `Inspect ${id}`, dueDate, originalDueDate: dueDate,
    source: "manual" as const, assignmentMode: "shared" as const, ...audit,
  });
  const rows = (day?: string) => new Map(listEquipment(handle.db, { ...options, today: day })
    .groups.flatMap(group => group.rows.map(row => [row.id, row] as const)));

  it("uses the household date before reminder delivery and offers only a unique task", () => {
    const { db } = handle;
    writeTx(db, tx => {
      tx.update(householdSetting).set({ timezone: "Asia/Tokyo" }).run();
      tx.insert(maintenanceOccurrence).values([
        task("morning", "placed"),
        task("tomorrow", "placed", "2026-01-03"),
        { ...task("closed", "placed"), status: "skipped", closedAtMs: 1 },
        task("later", "room-only", "2026-03-01"),
      ]).run();
    });
    const current = rows();
    expect(current.get("placed")).toMatchObject({
      openTaskCount: 2, overdueTaskCount: 1, dueTask: { id: "morning", title: "Inspect morning" },
    });
    expect(current.get("room-only")).toMatchObject({ openTaskCount: 1, overdueTaskCount: 0 });
    expect(current.get("room-only")?.dueTask).toBeUndefined();
    // A caller that already resolved the date supplies it directly.
    const nextDay = rows("2026-01-03").get("placed");
    expect(nextDay).toMatchObject({ openTaskCount: 2, overdueTaskCount: 2 });
    expect(nextDay?.dueTask).toBeUndefined();
  });

  it("matches Today for late, blocked, booked and condition work in one occurrence read", () => {
    const { db, sqlite } = handle;
    const viewer = seedUser(handle, { username: "review", name: "Reviewer" });
    writeTx(db, tx => {
      tx.insert(conditionRule).values({
        id: "battery", name: "Battery", scope: "asset", assetId: "room-only",
        kind: "low_battery", titleTemplate: "Battery", ...audit,
      }).run();
      tx.insert(maintenanceOccurrence).values([
        task("overdue", "placed", "2025-12-29"),
        { ...task("blocked", "placed"), status: "due", blockedReason: "Waiting for a part" },
        { ...task("booked", "secondary"), status: "due" },
        { ...task("alert", "room-only", "2026-01-04"), source: "condition", conditionRuleId: "battery" },
      ]).run();
      tx.insert(serviceProvider).values({ id: "provider", name: "Technician", ...audit }).run();
      tx.insert(serviceBooking).values({
        id: "visit", occurrenceId: "booked", providerId: "provider", status: "confirmed", requestedAtMs: 1, ...audit,
      }).run();
      tx.update(maintenanceOccurrence).set({ serviceBookingId: "visit" }).where(eq(maintenanceOccurrence.id, "booked")).run();
    });
    const queue = loadTodayWork(db, today, viewer.id, "attention", false);
    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      const current = rows(today);
      expect(prepare.mock.calls.filter(([sql]) => /from "maintenance_occurrence"/i.test(sql))).toHaveLength(1);
      expect(current.get("placed")).toMatchObject({ openTaskCount: 2, overdueTaskCount: 1, dueTask: { id: "overdue" } });
      expect(current.get("secondary")).toMatchObject({ openTaskCount: 1, overdueTaskCount: 0 });
      expect(current.get("room-only")).toMatchObject({ openTaskCount: 1, overdueTaskCount: 1, dueTask: { id: "alert" } });
      const linked = [...current.values()].flatMap(row => row.dueTask ? [row.dueTask.id] : []);
      expect(linked.sort()).toEqual(queue.tasks.map(row => row.id).sort());
    } finally {
      prepare.mockRestore();
    }
  });
});

describe("reviewing recorded rooms against House", () => {
  beforeEach(() => {
    setDbForTests(handle);
    login.id = seedUser(handle, { username: "review", name: "Room Reviewer" }).id;
    writeTx(handle.db, tx => {
      tx.insert(location).values({ id: "garage", parentId: "site", kind: "room", slug: "fixture-garage", name: "Garage",
        modelNodeId: "r-l-b", modelRevisionId: "rev", createdAtMs: 1, updatedAtMs: 1 }).run();
      tx.update(asset).set({ locationId: "garage" }).where(inArray(asset.id, [
        "placed", "old-model", "old-revision", "partial", "pending", "secondary", "retired", "virtual",
      ])).run();
      tx.update(asset).set({ locationId: "room", status: "planned" }).where(eq(asset.id, "legacy-room")).run();
      tx.update(assetPlacement).set({ posX: 0, posY: 0, posZ: 0 }).where(eq(assetPlacement.assetId, "legacy-room")).run();
    });
  });
  afterEach(() => {
    login.id = null;
    setDbForTests(null);
  });

  function review() {
    const rows = [...equipmentRoomDifferences(handle.db, ids).values()];
    expect(rows).toHaveLength(2);
    return { accountId: login.id!, idempotencyKey: newId(), rows };
  }

  it("only compares distinct current verified rooms with a complete physical marker", () => {
    const db = handle.db;
    expect(equipmentRoomDifferences(db, []).size).toBe(0);
    expect(equipmentRoomDifferences(db, ["unknown", "placed", "placed"])).toEqual(new Map([["placed", {
      assetId: "placed", name: "placed", updatedAtMs: 1, placementId: "pin-placed",
      assignedId: "garage", assignedPath: "Site · Garage", mappedId: "room", mappedPath: "Site · Workshop",
    }]]));
    expect(review().rows.map(row => row.assetId).sort()).toEqual(["legacy-room", "placed"]);
    writeTx(db, tx => {
      tx.update(asset).set({ locationId: "room" }).where(eq(asset.id, "placed")).run();
      tx.update(asset).set({ category: "software" }).where(eq(asset.id, "legacy-room")).run();
    });
    expect(equipmentRoomDifferences(db, ids).size).toBe(0);
  });

  it("clears only reviewed overrides, follows future marker moves and safely replays a lost reply", async () => {
    const db = handle.db;
    const future = 4_000_000_000_000;
    writeTx(db, tx => tx.update(asset).set({ updatedAtMs: future, notes: "Keep" }).where(eq(asset.id, "placed")).run());
    const before = db.select().from(assetPlacement).all();
    const input = review();
    const directory = listEquipment(db, { nowMs: Date.now(), batteryThresholdPct: 20, batteryStaleHours: 24 });
    const listed = directory.groups.flatMap(group => group.rows);
    for (const row of input.rows) expect(listed.find(unit => unit.id === row.assetId)?.roomDifference).toEqual(row);
    const saved = await saveHouseRooms(input);
    expect(saved).toEqual({ ok: true, data: { updatedCount: 2 } });
    expect(await saveHouseRooms(input)).toEqual(saved);
    expect(await saveHouseRooms({ ...input, rows: input.rows.slice(1) })).toMatchObject({ ok: false, error: "equipment_changed" });
    expect(db.select().from(assetPlacement).all()).toEqual(before);
    const read = (id: string) => db.select().from(asset).where(eq(asset.id, id)).get();
    expect(read("placed")).toMatchObject({ locationId: null, notes: "Keep", updatedAtMs: future + 1, updatedBy: login.id });
    expect(read("legacy-room")).toMatchObject({ locationId: null, status: "planned" });
    expect(read("both-rooms")).toMatchObject({ locationId: "room", updatedAtMs: 1 });
    const audits = db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all();
    expect(audits).toHaveLength(2);
    for (const item of input.rows) {
      expect(audits.find(event => event.entityId === item.assetId)).toMatchObject({
        entityTable: "asset", actorUserId: login.id, action: "updated",
        changesJson: JSON.stringify({ locationId: [item.assignedId, null] }),
      });
    }
    expect(equipmentRoomDifferences(db, ids).size).toBe(0);
    const room = () => listEquipment(db, { nowMs: 2000, batteryThresholdPct: 20, batteryStaleHours: 24 })
      .groups.flatMap(group => group.rows).find(item => item.id === "placed");
    expect(room()).toMatchObject({ locationId: "room", mappedKind: "room" });
    writeTx(db, tx => tx.update(assetPlacement).set({ modelNodeId: "r-l-b" }).where(eq(assetPlacement.assetId, "placed")).run());
    expect(room()).toMatchObject({ locationId: "garage", mappedKind: "room" });
  });

  it.each(["asset", "version", "assigned", "placement", "marker", "room", "parent", "floor", "revision", "model", "replacement"])(
    "rejects the entire selection after a change to the %s", async change => {
      const db = handle.db;
      const input = review();
      writeTx(db, tx => {
        const unit = eq(asset.id, "placed");
        const pin = eq(assetPlacement.assetId, "placed");
        if (change === "asset") tx.update(asset).set({ name: "Renamed" }).where(unit).run();
        if (change === "version") tx.update(asset).set({ updatedAtMs: 2 }).where(unit).run();
        if (change === "assigned") tx.update(asset).set({ locationId: "unstamped" }).where(unit).run();
        if (change === "placement") tx.update(assetPlacement).set({ id: "other-pin" }).where(pin).run();
        if (change === "marker") tx.update(assetPlacement).set({ modelNodeId: "r-l-b" }).where(pin).run();
        if (change === "room") tx.update(location).set({ needsReconciliation: true }).where(eq(location.id, "room")).run();
        if (change === "parent") tx.update(location).set({ name: "New name" }).where(eq(location.id, "site")).run();
        if (change === "floor") tx.update(modelNode).set({ kind: "floor" }).where(eq(modelNode.id, "room-node")).run();
        if (change === "revision") tx.update(householdSetting).set({ currentModelRevisionId: "previous" }).run();
        if (change === "model") tx.update(householdSetting).set({ currentModelId: "other-model" }).run();
        if (change === "replacement") tx.update(asset).set({ replacedByAssetId: "room-only" }).where(unit).run();
      });
      const before = db.select().from(asset).all();
      expect(await saveHouseRooms(input)).toMatchObject({ ok: false, error: "equipment_changed" });
      expect(db.select().from(asset).all()).toEqual(before);
      expect(db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all()).toHaveLength(0);
    },
  );

  it("refuses duplicate, empty, oversized and cross-account reviews", async () => {
    const input = review();
    for (const rows of [[], [...input.rows, input.rows[0]], Array.from({ length: 201 }, (_, i) => ({ ...input.rows[0], assetId: String(i) }))]) {
      expect(await saveHouseRooms({ ...input, rows })).toMatchObject({ ok: false, error: "invalid_request" });
    }
    login.id = "different-user";
    expect(await saveHouseRooms(input)).toMatchObject({ ok: false, error: "account_changed" });
    login.id = null;
    expect(await saveHouseRooms(input)).toMatchObject({ ok: false, error: "unauthorized" });
    expect(equipmentRoomDifferences(handle.db, ids).size).toBe(2);
  });
});

describe("suggesting equipment rooms for system coverage", () => {
  it("uses verified rooms by ID, respects overrides and excludes reference levels and non-installed equipment", () => {
    const db = handle.db;
    writeTx(db, tx => {
      const audit = { createdAtMs: 1, updatedAtMs: 1 };
      tx.insert(modelNode).values({ id: "level-node", revisionId: "rev", nodeId: "floor", kind: "floor", name: "Upper" }).run();
      tx.insert(location).values([
        { id: "level", parentId: "site", kind: "floor", slug: "upper", name: "Upper", modelNodeId: "floor", modelRevisionId: "rev", ...audit },
        { id: "upper-room", parentId: "level", kind: "room", slug: "upper-room", name: "Workshop", modelNodeId: "r-l-b", modelRevisionId: "rev", ...audit },
        { id: "yard", parentId: "site", kind: "zone", slug: "yard", name: "Yard", ...audit },
      ]).run();
      tx.update(asset).set({ locationId: null }).where(inArray(asset.id, ["old-model", "old-revision", "partial", "pending"])).run();
      const base = { ...audit, name: "Sensor", category: "other", status: "installed", locationId: "room" } as const;
      tx.insert(asset).values([
        { ...base, id: "planned", status: "planned" },
        { ...base, id: "software", category: "software" },
        { ...base, id: "replaced", replacedByAssetId: "room-only" },
        { ...base, id: "level-only", locationId: null },
        { ...base, id: "yard-light", locationId: "yard" },
      ]).run();
      tx.insert(assetPlacement).values({ id: "pin-yard", assetId: "yard-light", placementKind: "body",
        modelRevisionId: "rev", modelNodeId: "r-l-a", posX: 1, posY: 0, posZ: 1, ...audit }).run();
      tx.insert(assetPlacement).values({ id: "pin-level", assetId: "level-only", placementKind: "body",
        modelRevisionId: "rev", modelNodeId: "floor", posX: 1, posY: 0, posZ: 1, ...audit }).run();
    });
    const options = { nowMs: 2000, batteryThresholdPct: 20, batteryStaleHours: 24 };
    const directory = () => listEquipment(db, options).groups.flatMap(group => group.rows);
    const rooms = () => {
      const verified = Object.fromEntries(systemEquipmentOptions(db).filter(row => row.coverageRoomId)
        .map(row => [row.id, row.coverageRoomId]));
      const offered = directoryRooms(directory()).selection.coverageSources;
      expect(Object.fromEntries(offered.map(row => [row.assetId, row.locationId]))).toEqual(verified);
      return verified;
    };
    expect(rooms()).toEqual({ "room-only": "room", placed: "room", "legacy-room": "upper-room", "both-rooms": "room" });
    expect(directoryRooms(directory()).labels.sort()).toEqual(["Site · Workshop", "Upper · Workshop"]);
    expect(directoryRooms(directory().filter(row => row.id === "yard-light")).labels).toEqual([]);
    expect(systemEquipmentOptions(db, ["unknown", "placed", "placed"])).toMatchObject([{ id: "placed", coverageRoomId: "room" }]);
    expect(systemEquipmentOptions(db, [])).toEqual([]);
    writeTx(db, tx => tx.update(asset).set({ locationId: "upper-room" }).where(eq(asset.id, "placed")).run());
    expect(rooms()).toHaveProperty("placed", "upper-room");
    writeTx(db, tx => tx.update(asset).set({ locationId: "level" }).where(eq(asset.id, "placed")).run());
    expect(rooms()).not.toHaveProperty("placed");
    writeTx(db, tx => tx.update(location).set({ needsReconciliation: true }).where(eq(location.id, "room")).run());
    expect(rooms()).toEqual({ "legacy-room": "upper-room" });
    writeTx(db, tx => tx.update(householdSetting).set({ currentModelRevisionId: "previous" }).run());
    expect(rooms()).toEqual({});
  });
});

describe("saved House symbols in the equipment directory", () => {
  it("offers only ungrouped physical units with explicit current symbols in a House group", () => {
    const db = handle.db;
    writeTx(db, tx => {
      tx.update(assetPlacement).set({ symbol: "sensor" }).run();
      tx.update(assetPlacement).set({ posX: 0, posY: 0, posZ: 0 })
        .where(inArray(assetPlacement.assetId, ["legacy-room", "both-rooms"])).run();
      tx.update(asset).set({ name: "Monitor", manufacturer: "Demo", modelName: "A" })
        .where(inArray(asset.id, ["placed", "legacy-room"])).run();
      tx.update(asset).set({ status: "planned" }).where(eq(asset.id, "placed")).run();
      tx.insert(system).values([
        { id: "current", name: "Current", kind: "other", createdAtMs: 1, updatedAtMs: 1 },
        { id: "old", name: "Old", kind: "other", status: "decommissioned", createdAtMs: 1, updatedAtMs: 1 },
      ]).run();
      tx.insert(systemAsset).values([
        { systemId: "current", assetId: "both-rooms" }, { systemId: "old", assetId: "placed" },
      ]).run();
    });
    const rows = houseGroupCandidates(db);
    expect(rows).toHaveLength(2);
    const snapshot = systemHouseData(db, ["both-rooms", "both-rooms"]);
    expect(snapshot.symbols).toEqual(equipmentHouseSymbols(db));
    expect(snapshot.destinations).toEqual(equipmentHouseDestinations(db, ["both-rooms"]));
    expect(houseGroupCandidates(db, undefined, undefined, snapshot.symbols)).toEqual(rows);
    expect(systemHouseData(db, []).destinations.size).toBe(0);
    const placed = rows.find(row => row.id === "placed");
    expect(placed).toMatchObject({
      name: "Monitor", locationPath: "Room from House · Site · Workshop", houseSymbol: "sensor",
      reference: "Planned · Demo A · Ref …placed", reviewHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(rows.find(row => row.id === "legacy-room")?.reference).toBe("Demo A · Ref …acy-room");
    expect(houseGroupCandidates(db, ["unknown", "placed", "placed"])).toEqual([placed]);
    expect(houseGroupCandidates(db, [])).toEqual([]);
    writeTx(db, tx => {
      tx.update(asset).set({ category: "software" }).where(eq(asset.id, "placed")).run();
      tx.update(assetPlacement).set({ symbol: "robot_vacuum" }).where(eq(assetPlacement.assetId, "legacy-room")).run();
    });
    expect(houseGroupCandidates(db)).toEqual([]);
    writeTx(db, tx => {
      tx.update(asset).set({ category: "hvac", replacedByAssetId: "room-only" }).where(eq(asset.id, "placed")).run();
      tx.update(assetPlacement).set({ symbol: null }).where(eq(assetPlacement.assetId, "legacy-room")).run();
    });
    expect(houseGroupCandidates(db)).toEqual([]);
  });

  it("only identifies fully positioned current physical bodies within the requested set", () => {
    const db = handle.db;
    writeTx(db, tx => {
      // Reusing the same node ID in another model or revision must not validate an old placement.
      tx.insert(modelNode).values([
        { id: "previous-room", revisionId: "previous", nodeId: "r-l-a", kind: "room", name: "Old workshop" },
        { id: "other-room", revisionId: "other", nodeId: "r-l-a", kind: "room", name: "Other workshop" },
        { id: "outside", revisionId: "rev", nodeId: "f-main", kind: "floor", name: "Main level" },
      ]).run();
      tx.update(assetPlacement).set({ symbol: "wifi_access_point" }).run();
      tx.insert(assetPlacement).values({
        id: "outside-light", assetId: "unlocated", modelRevisionId: "rev", modelNodeId: "f-main",
        posX: 0, posY: 0, posZ: 0, symbol: "lamp_post", createdAtMs: 1, updatedAtMs: 1,
      }).run();
      tx.update(asset).set({ status: "planned", category: "appliance" }).where(eq(asset.id, "placed")).run();
    });
    expect(equipmentHouseSymbols(db, [])).toEqual(new Map());
    expect(equipmentHouseSymbols(db, ["placed", "placed", "unknown"])).toEqual(new Map([["placed", "wifi_access_point"]]));
    expect(equipmentHouseSymbols(db, ids)).toEqual(new Map([["placed", "wifi_access_point"], ["unlocated", "lamp_post"]]));
    const options = { nowMs: 2000, batteryThresholdPct: 20, batteryStaleHours: 24 };
    const rows = listEquipment(db, options).groups.flatMap(group => group.rows);
    expect(rows.find(row => row.id === "placed")).toMatchObject({ houseSymbol: "wifi_access_point", category: "appliance" });
    expect(rows.find(row => row.id === "unlocated")).toMatchObject({ houseSymbol: "lamp_post", locationId: null });
    expect(rows.filter(row => row.houseSymbol !== null)).toHaveLength(2);
    const hits = (query: string) => searchRecords(db, query, { kind: "equipment" }).flatMap(group => group.hits);
    expect(hits("network Workshop")).toMatchObject([{ id: "placed", secondary: expect.stringContaining("House symbol · Wi-Fi access point") }]);
    const prepare = vi.spyOn(handle.sqlite, "prepare");
    try {
      expect(hits("lighting")).toMatchObject([{
        id: "unlocated", secondary: expect.stringContaining("Lantern post"),
        alternate: { text: "Locate", href: "/house?sel=equipment:outside-light" },
      }]);
      expect(prepare.mock.calls.filter(([sql]) => /from "asset_placement"/i.test(sql))).toHaveLength(1);
    } finally {
      prepare.mockRestore();
    }
    expect(hits("access point").map(item => item.id)).toEqual(["placed"]);
    const trash = listTrashEquipment(db, options).groups.flatMap(group => group.rows);
    expect(trash).toMatchObject([{ id: "retired", houseSymbol: null }]);
  });

  it("ignores automatic and unknown symbols, stale models and replaced equipment", () => {
    const db = handle.db;
    const symbols = () => equipmentHouseSymbols(db, ["placed"]);
    writeTx(db, tx => tx.update(asset).set({ category: "electrical" }).where(eq(asset.id, "placed")).run());
    expect(symbols().size).toBe(0);
    writeTx(db, tx => tx.update(assetPlacement).set({ symbol: "future-lamp" }).where(eq(assetPlacement.assetId, "placed")).run());
    expect(symbols().size).toBe(0);
    writeTx(db, tx => {
      tx.update(assetPlacement).set({ symbol: "wall_lamp" }).where(eq(assetPlacement.assetId, "placed")).run();
      tx.update(householdSetting).set({ currentModelId: "other-model" }).where(eq(householdSetting.id, "household")).run();
    });
    expect(symbols().size).toBe(0);
    writeTx(db, tx => {
      tx.update(householdSetting).set({ currentModelId: "fixture" }).where(eq(householdSetting.id, "household")).run();
      tx.update(asset).set({ replacedByAssetId: "room-only" }).where(eq(asset.id, "placed")).run();
    });
    expect(symbols().size).toBe(0);
  });
});

describe("equipment and compatible supply map destinations", () => {
  it("uses verified House rooms in equipment choices and supply links without changing eligibility", () => {
    const db = handle.db;
    const invalid = ["old-model", "old-revision", "partial", "pending", "retired", "virtual"];
    writeTx(db, tx => {
      tx.insert(location).values({ id: "garage", parentId: "site", kind: "room", slug: "fixture-garage", name: "Garage",
        modelNodeId: "r-l-b", modelRevisionId: "rev", createdAtMs: 1, updatedAtMs: 1 }).run();
      tx.update(asset).set({ locationId: null }).where(inArray(asset.id, invalid)).run();
      tx.update(asset).set({ status: "planned" }).where(eq(asset.id, "placed")).run();
      tx.update(asset).set({ replacedByAssetId: "secondary" }).where(eq(asset.id, "unlocated")).run();
      tx.update(asset).set({ replacesAssetId: "unlocated" }).where(eq(asset.id, "secondary")).run();
      tx.insert(part).values({ id: "filter", name: "Filter", trackingMode: "discrete", unit: "pcs",
        createdAtMs: 1, updatedAtMs: 1 }).run();
      tx.insert(partCompatibility).values([
        { id: "unit", partId: "filter", assetId: "placed", confidence: "confirmed" },
        { id: "override", partId: "filter", assetId: "both-rooms", confidence: "confirmed" },
        { id: "model", partId: "filter", manufacturer: "Demo", assetModelName: "A", confidence: "likely" },
      ]).run();
    });

    const choices = new Map(listAssetOptions(db).map(row => [row.id, row]));
    const expected = { id: "placed", name: "placed", locationName: "Room from House · Site · Workshop" };
    expect(choices.get("placed")).toEqual(expected);
    expect(choices.get("legacy-room")?.locationName).toBe("Room from House · Site · Garage");
    expect(choices.get("both-rooms")?.locationName).toBe("Site · Workshop");
    for (const id of invalid) expect(choices.get(id)?.locationName).toBeNull();
    expect(choices.has("secondary")).toBe(true);
    expect(choices.has("unlocated")).toBe(false);
    const spares = listSpareOptions(db, "room-only");
    expect(spares).toContainEqual({ ...expected, category: "other" });
    expect(spares.map(row => row.id)).toEqual(ids.filter(id =>
      !["room-only", "retired", "unlocated", "secondary"].includes(id)).sort());

    const detail = readPartDetail(db, "filter", { today: "2026-01-01", horizonDays: 30 });
    expect(detail?.compatibility).toEqual(expect.arrayContaining([
      expect.objectContaining({ assetId: "placed", locationName: expected.locationName }),
      expect.objectContaining({ assetId: "both-rooms", locationName: "Site · Workshop" }),
      expect.objectContaining({ assetId: null, label: "Demo A", locationName: null }),
    ]));
    expect(db.select({ assigned: asset.locationId }).from(asset).where(eq(asset.id, "placed")).get()?.assigned).toBeNull();
  });

  it("finds the equipment using each supply without promoting a fit or counting a replaced unit", () => {
    const db = handle.db;
    const options = { today: "2026-01-01", horizonDays: 30 };
    writeTx(db, tx => {
      tx.update(asset).set({ name: "Intake" }).where(eq(asset.id, "placed")).run();
      tx.update(asset).set({ name: "Intake", status: "planned" }).where(eq(asset.id, "room-only")).run();
      tx.update(asset).set({ replacedByAssetId: "secondary" }).where(eq(asset.id, "unlocated")).run();
      tx.update(asset).set({ replacesAssetId: "unlocated", name: "Pump" }).where(eq(asset.id, "secondary")).run();
      tx.insert(part).values([
        { id: "pad", name: "Mesh pad", trackingMode: "discrete", unit: "pcs", createdAtMs: 1, updatedAtMs: 1 },
        { id: "oil", name: "Oil", trackingMode: "measured", unit: "l", createdAtMs: 1, updatedAtMs: 1 },
      ]).run();
      tx.insert(assetConsumable).values([
        { id: "first", partId: "pad", assetId: "placed", role: "filter", qtyMilli: 2000 },
        { id: "second", partId: "pad", assetId: "placed", role: "other", qtyMilli: 1000 },
        { id: "third", partId: "pad", assetId: "room-only", role: "filter", qtyMilli: 3000 },
        { id: "past", partId: "pad", assetId: "retired", role: "bag", qtyMilli: 1000 },
        { id: "prior", partId: "oil", assetId: "unlocated", role: "fluid", qtyMilli: 750 },
        { id: "now", partId: "oil", assetId: "secondary", role: "fluid", qtyMilli: 250 },
      ]).run();
      tx.insert(partCompatibility).values([
        { id: "overlap", partId: "pad", assetId: "placed", confidence: "unverified" },
        { id: "old", partId: "pad", assetId: "retired", confidence: "confirmed" },
        { id: "replaced", partId: "pad", assetId: "unlocated", confidence: "likely" },
        { id: "model", partId: "pad", assetModelName: "H7", confidence: "likely" },
      ]).run();
    });

    const list = listSupplies(db, options).rows;
    const pad = list.find(row => row.partId === "pad")!;
    expect(pad.usedByAssetNames).toEqual(["Intake"]);
    expect(pad.plannedAssetNames).toEqual(["Intake"]);
    expect(pad.compatibleAssetNames).toEqual(["H7", "retired", "unlocated"]);
    expect(matchesQuery(pad, "intake filter workshop")).toBe(true);
    expect(matchesQuery(pad, "bag")).toBe(false);
    expect(matchesQuery(pad, "h7")).toBe(true);
    const oil = list.find(row => row.partId === "oil")!;
    expect(oil.usedByAssetNames).toEqual(["Pump"]);
    expect(matchesQuery(oil, "pump oil")).toBe(true);
    expect(matchesQuery(oil, "unlocated")).toBe(false);

    const detail = readPartDetail(db, "pad", options)!;
    const mapped = { assetId: "placed", name: "Intake", status: "installed", locationName: "Room from House · Site · Workshop" };
    expect(detail.usage).toEqual([
      { ...mapped, id: "first", role: "filter", qtyMilli: 2000 },
      { ...mapped, id: "second", role: "other", qtyMilli: 1000 },
      { id: "third", assetId: "room-only", name: "Intake", status: "planned", locationName: "Site · Workshop", role: "filter", qtyMilli: 3000 },
    ]);
    expect(detail.compatibility).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "overlap", active: true, status: "installed", confidence: "unverified" }),
      expect.objectContaining({ id: "old", active: false, status: "retired", confidence: "confirmed" }),
      expect.objectContaining({ id: "replaced", active: false, replacedByAssetId: "secondary" }),
      expect.objectContaining({ id: "model", active: false, status: null, assetId: null }),
    ]));
    expect(readPartDetail(db, "oil", options)?.usage).toEqual([
      { id: "now", assetId: "secondary", name: "Pump", status: "installed", locationName: null, role: "fluid", qtyMilli: 250 },
    ]);
  });

  it("uses a placement for Locate and a verified room for Room in the directory", () => {
    const options = { nowMs: 2000, batteryThresholdPct: 20, batteryStaleHours: 24 };
    const directory = () => new Map(listEquipment(handle.db, options).groups.flatMap(
      group => group.rows.map(row => [row.id, row.houseLink] as const),
    ));
    const rows = directory();
    expect(rows.get("placed")).toEqual({ kind: "equipment", href: "/house?sel=equipment:pin-placed" });
    expect(rows.get("legacy-room")).toEqual({ kind: "room", href: "/house?sel=room:r-l-b" });
    for (const id of ["room-only", "both-rooms", "partial", "pending", "old-model", "old-revision"]) {
      expect(rows.get(id)).toEqual({ kind: "room", href: "/house?sel=room:r-l-a" });
    }
    for (const id of ["unlocated", "secondary", "unmapped", "virtual"]) expect(rows.get(id)).toBeUndefined();
    writeTx(handle.db, tx => tx.update(householdSetting).set({ currentModelRevisionId: null }).run());
    expect([...directory().values()].some(Boolean)).toBe(false);
  });

  it("opens a verified marker or just the room directly from an equipment result", () => {
    const { db, sqlite } = handle;
    writeTx(db, tx => tx.update(asset).set({ manufacturer: "Demo" }).run());
    const results = () => searchRecords(db, "Demo", { kind: "equipment", limit: 50 })[0]!.hits;
    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      const rows = new Map(results().map(hit => [hit.id, hit]));
      expect(rows.size).toBe(ids.length);
      expect(prepare.mock.calls.filter(([sql]) => /from "asset_placement"/i.test(sql))).toHaveLength(1);
      expect(rows.get("placed")).toMatchObject({
        href: "/equipment/placed",
        alternate: { text: "Locate", href: "/house?sel=equipment:pin-placed", label: expect.stringContaining("Locate placed in House") },
      });
      expect(rows.get("legacy-room")?.alternate).toMatchObject({ text: "Room", href: "/house?sel=room:r-l-b" });
      for (const id of ["room-only", "both-rooms", "partial", "pending", "old-model", "old-revision"]) {
        expect(rows.get(id)).toMatchObject({
          href: `/equipment/${id}`, alternate: { text: "Room", href: "/house?sel=room:r-l-a", label: expect.stringContaining(id) },
        });
      }
      for (const id of ["unlocated", "secondary", "unmapped", "virtual", "retired"]) expect(rows.get(id)?.alternate).toBeUndefined();
    } finally {
      prepare.mockRestore();
    }
    writeTx(db, tx => tx.update(householdSetting).set({ currentModelRevisionId: null }).run());
    expect(results().some(hit => hit.alternate)).toBe(false);
  });

  it("distinguishes identical equipment and its House actions across pages", () => {
    const { db } = handle;
    writeTx(db, tx => {
      tx.update(asset).set({ name: "Side lamp", locationId: "room" }).where(inArray(asset.id, ["placed", "room-only"])).run();
    });
    const page = (offset: number) => searchRecords(db, "side lamp", { kind: "equipment", limit: 1, offset })[0];
    expect(page(0)).toMatchObject({ hasMore: true, hits: [{
      id: "placed", secondary: expect.stringContaining("Ref placed"),
      alternate: { text: "Locate", label: expect.stringContaining("Ref placed") },
    }] });
    expect(page(1)).toMatchObject({ hasMore: false, hits: [{
      id: "room-only", secondary: expect.stringContaining("Ref …oom-only"),
      alternate: { text: "Room", label: expect.stringContaining("Ref …oom-only") },
    }] });
    expect(searchRecords(db, "lamp Ref …oom-only", { kind: "equipment" })[0]?.hits).toMatchObject([{ id: "room-only" }]);
    writeTx(db, tx => tx.update(asset).set({ modelName: "Different model" }).where(eq(asset.id, "room-only")).run());
    expect(page(0)?.hits[0]?.secondary).not.toContain("Ref ");
    expect(page(1)?.hits[0]?.secondary).toContain("Different model");
    expect(page(1)?.hits[0]?.secondary).not.toContain("Ref ");
  });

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
    const choices = new Map(listAssetOptions(db).map(row => [row.id, row.locationName]));
    expect(choices.get("placed")).toBe("Map level only · Main level");
    expect(choices.get("room-only")).toBe("Workshop building · Main level");
    expect(choices.get("legacy-room")).toBeNull();
    const hit = searchRecords(db, "Main level placed", { kind: "equipment" }).flatMap(group => group.hits);
    expect(hit).toMatchObject([{ id: "placed", secondary: expect.stringContaining("Map level · Main level") }]);
    writeTx(db, tx => tx.update(location).set({ needsReconciliation: true }).where(eq(location.id, "level")).run());
    expect(directory(["level"]).map(row => row.id)).toEqual(["room-only"]);
    expect(listAssetOptions(db).find(row => row.id === "placed")?.locationName).toBeNull();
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
