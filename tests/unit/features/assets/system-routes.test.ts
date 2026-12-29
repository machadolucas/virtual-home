import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import {
  asset, assetPlacement, attachment, attachmentLink, auditLog, householdSetting, idempotencyKey, infraEndpoint, infraRoute, infraRoutePoint,
  location, modelNode, modelRevision, project, system, systemAsset, systemLocation, type InfraMedium,
} from "@/db/schema";
import { SYSTEM_ROUTES_RECEIPT_PREFIX } from "@/server/api/action";
import { runHousekeeping } from "@/worker/jobs/housekeeping";
import { changeSystemRoutes } from "@/server/actions/assets/systemRoutes";
import { saveHouseSetup } from "@/server/actions/assets/houseSetup";
import { addSystemMembers } from "@/server/actions/assets/systems";
import { houseGroupCandidates } from "@/server/queries/assets/houseGroups";
import { listSystemRoutes } from "@/server/queries/assets/systemRoutes";
import { searchRecords } from "@/server/queries/search";
import { seedUser } from "../../../helpers/db";
import { expectRefusal, makeWorld, seedAsset, teardown, unwrap, type World } from "../inventory/actionSetup";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {}
  return {
    UnauthorizedError,
    requireSession: async () => ({ user: { id: auth.userId } }),
    requireFreshSession: async () => {
      if (!auth.userId) throw new UnauthorizedError();
      return { user: { id: auth.userId } };
    },
  };
});

const stamp = { createdAtMs: 1, updatedAtMs: 2 };
let world: World;
beforeEach(() => {
  world = makeWorld();
  auth.userId = world.user.id;
  writeTx(world.handle.db, tx => {
    const revision = { modelId: "home", schemaVersion: "1", generatedAtMs: 1, importedAtMs: 1, coordinateSystemJson: "{}", nodeCount: 3 };
    tx.insert(modelRevision).values([
      { ...revision, id: "rev", contentHash: "new", status: "current" },
      { ...revision, id: "old", contentHash: "old", status: "superseded" },
    ]).run();
    tx.update(householdSetting).set({ currentModelId: "home", currentModelRevisionId: "rev" }).run();
    tx.insert(modelNode).values([
      { id: "floor", revisionId: "rev", nodeId: "f", kind: "floor", name: "Lower" },
      { id: "room", revisionId: "rev", nodeId: "r", kind: "room", name: "Original", parentNodeId: "f" },
      { id: "wall", revisionId: "rev", nodeId: "w", kind: "surface", name: "Wall" },
    ]).run();
    tx.insert(location).values({ id: "hall", kind: "room", parentId: world.propertyId, slug: "hall",
      name: "Hall", modelNodeId: "r", modelRevisionId: "rev", ...stamp }).run();
    tx.insert(system).values([
      { id: "a", name: "Heating", kind: "heating", ...stamp },
      { id: "b", name: "Retired", kind: "other", status: "decommissioned", ...stamp },
    ]).run();
    tx.insert(infraEndpoint).values([
      { id: "start", name: "Pump", kind: "source", modelRevisionId: "rev", modelNodeId: "r", ...stamp },
      { id: "end", name: "Meter", kind: "meter", ...stamp },
    ]).run();
  });
});
afterEach(() => teardown(world));

function seed(id: string, values: Partial<typeof infraRoute.$inferInsert> = {}) {
  writeTx(world.handle.db, tx => {
    tx.insert(infraRoute).values({
      id, name: id, medium: "heating_water", modelRevisionId: "rev", nominalSize: "DN20",
      offsetSurfaceId: "w", offsetM: 0.3, fromEndpointId: "start", toEndpointId: "end", ...stamp, ...values,
    }).run();
    for (const [seq, roomId] of ["r", "r", null, "r"].entries()) {
      tx.insert(infraRoutePoint).values({ id: id + seq, routeId: id, seq, roomId, floorId: "f",
        modelNodeId: roomId ?? "f", posX: seq, posY: 1, posZ: 2 }).run();
    }
  });
  return { id, modelRevisionId: values.modelRevisionId ?? "rev", updatedAtMs: 2 };
}

function change(...routes: ReturnType<typeof seed>[]) {
  return { systemId: "a", expectedSystemUpdatedAtMs: 2, operation: "link", routes, idempotencyKey: "test-request" };
}

function create(...routes: ReturnType<typeof seed>[]) {
  return { operation: "create", name: "  Lower heating  ", kind: "heating", routes, idempotencyKey: "create-request" };
}

function setupRow(id: string, medium: InfraMedium, lifecycle: "installed" | "planned" = "installed") {
  return { ...seed(id, { medium, lifecycle }), medium, lifecycle };
}

function setup(...routes: ReturnType<typeof setupRow>[]) {
  return { operation: "setup", expectedAccountId: world.user.id, routes, idempotencyKey: "setup-request" };
}

function transfer(operation: "move" | "split", ...routes: ReturnType<typeof seed>[]) {
  const review = { expectedAccountId: world.user.id, routes, sourceSystemId: "a", expectedSourceUpdatedAtMs: 2,
    idempotencyKey: "transfer-request" };
  return operation === "move" ? { ...review, operation, systemId: "c", expectedSystemUpdatedAtMs: 2 }
    : { ...review, operation, name: "  Lower heating  ", kind: "heating" };
}

function addDestination() {
  writeTx(world.handle.db, tx => tx.insert(system).values({ id: "c", name: "Upper heating", kind: "heating", ...stamp }).run());
}

it.each(["move", "split"] as const)("can %s only the reviewed runs without rewriting drawings or repeating a lost save", async operation => {
  const { db } = world.handle;
  addDestination();
  const assetId = seedAsset(world);
  writeTx(db, tx => {
    tx.insert(systemAsset).values({ systemId: "a", assetId, role: "valve" }).run();
    tx.insert(systemLocation).values({ systemId: "a", locationId: "hall" }).run();
    tx.insert(project).values({ id: "install", name: "Extension", kind: "installation", ...stamp }).run();
  });
  const first = seed("Pipe", { systemId: "a", notes: "Keep", installedOn: "2025-07-14", projectId: "install" });
  const planned = seed("Return", { systemId: "a", lifecycle: "planned" });
  seed("Unselected", { systemId: "a" });
  writeTx(db, tx => {
    tx.insert(attachment).values({ id: "photo", kind: "photo", mime: "image/png", byteSize: 10, sha256: "fixture",
      storagePath: "fixture.png", originalFilename: "fixture.png", ...stamp }).run();
    tx.insert(attachmentLink).values({ id: "image", attachmentId: "photo", entityKind: "infra_route", entityId: first.id, role: "photo" }).run();
  });
  const otherData = () => ({
    points: db.select().from(infraRoutePoint).all(), endpoints: db.select().from(infraEndpoint).all(),
    photos: db.select().from(attachmentLink).all(), members: db.select().from(systemAsset).all(),
    coverage: db.select().from(systemLocation).all(),
  });
  const preserved = otherData();
  const before = db.select().from(infraRoute).all();
  const input = transfer(operation, first, planned);
  vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Synthetic refresh failure"); });
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("internal");
  auth.userId = "";
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("unauthorized");
  auth.userId = seedUser(world.handle, { username: "other", name: "Other" }).id;
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("account_changed");
  auth.userId = world.user.id;
  const saved = unwrap(await changeSystemRoutes(input));
  expect(saved).toEqual(operation === "move" ? { changedCount: 2 } : { changedCount: 2, createdSystemId: expect.any(String) });
  const destination = saved.createdSystemId ?? "c";
  const systems = db.select().from(system).all();
  expect(systems).toHaveLength(operation === "move" ? 3 : 4);
  const updatedAtMs = systems.find(row => row.id === "a")!.updatedAtMs;
  expect(updatedAtMs).toBeGreaterThan(2);
  expect(systems.find(row => row.id === destination)).toMatchObject({
    updatedAtMs, name: operation === "move" ? "Upper heating" : "Lower heating", kind: "heating", status: "active",
  });
  expect(db.select().from(infraRoute).all()).toEqual(before.map(row => row.id === "Unselected" ? row : {
    ...row, systemId: destination, updatedBy: world.user.id, updatedAtMs,
  }));
  expect(otherData()).toEqual(preserved);
  expect(expectRefusal(await changeSystemRoutes({ ...input, routes: [first] }))).toBe("system_routes_changed");
  const audit = () => db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all();
  expect(audit()).toHaveLength(operation === "move" ? 2 : 3);
  for (const route of input.routes) expect(audit()).toContainEqual(expect.objectContaining({
    entityTable: "infra_route", entityId: route.id, action: "updated", changesJson: JSON.stringify({ systemId: ["a", destination] }),
  }));
  // A delayed confirmation cannot undo a later decision, even if the original group is now empty.
  const reverse = { ...transfer("move", { ...first, updatedAtMs }, { ...planned, updatedAtMs }), idempotencyKey: "reverse-request",
    sourceSystemId: destination, expectedSourceUpdatedAtMs: updatedAtMs, systemId: "a", expectedSystemUpdatedAtMs: updatedAtMs };
  expect(unwrap(await changeSystemRoutes(reverse))).toEqual({ changedCount: 2 });
  expect(unwrap(await changeSystemRoutes(input))).toEqual(saved);
  expect(db.select().from(infraRoute).all().every(row => row.systemId === "a")).toBe(true);
  expect(db.select().from(idempotencyKey).all()).toHaveLength(2);
  expect(audit()).toHaveLength(operation === "move" ? 2 : 3);
});

it("requires a distinct active destination and unchanged source for transfers", async () => {
  const { db } = world.handle;
  addDestination();
  const pipe = seed("Pipe", { systemId: "a" });
  const move = transfer("move", pipe);
  const split = transfer("split", pipe);
  for (const patch of [{ systemId: "a" }, { systemId: "b" }, { systemId: "missing" }, { expectedSystemUpdatedAtMs: 1 }]) {
    expect(expectRefusal(await changeSystemRoutes({ ...move, ...patch }))).toBe("system_changed");
  }
  for (const input of [move, split]) {
    for (const patch of [{ sourceSystemId: "missing" }, { sourceSystemId: "b" }, { expectedSourceUpdatedAtMs: 1 }]) {
      expect(expectRefusal(await changeSystemRoutes({ ...input, ...patch }))).toBe("system_changed");
    }
    for (const patch of [{ expectedAccountId: undefined }, { expectedSourceUpdatedAtMs: undefined }, { sourceSystemId: "" },
      { routes: [] }, { routes: [pipe, pipe] }, { routes: Array.from({ length: 201 }, (_, i) => ({ ...pipe, id: String(i) })) },
      { equipment: {} }]) {
      expect(expectRefusal(await changeSystemRoutes({ ...input, ...patch }))).toBe("invalid_request");
    }
  }
  expect(expectRefusal(await changeSystemRoutes({ ...split, name: "  HEATING " }))).toBe("system_name_taken");
  expect(expectRefusal(await changeSystemRoutes({ ...split, systemId: "c" }))).toBe("invalid_request");
  expect(db.select().from(system).all()).toHaveLength(3);
  expect(db.select().from(infraRoute).get()?.systemId).toBe("a");
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
});

it.each(["move", "split"] as const)("refuses to %s the whole selection after a changed or ineligible run", async operation => {
  const { db } = world.handle;
  addDestination();
  const first = seed("Pipe", { systemId: "a" });
  const second = seed("Return", { systemId: "a" });
  const misplaced = seed("Misplaced", { systemId: "a" });
  writeTx(db, tx => tx.update(infraRoutePoint).set({ roomId: "lost" }).where(eq(infraRoutePoint.routeId, misplaced.id)).run());
  for (const reviewed of [
    { ...second, updatedAtMs: 1 }, { ...second, modelRevisionId: "old" }, { ...second, id: "missing" },
    seed("Unlinked"), seed("Reassigned", { systemId: "c" }), seed("Removed", { systemId: "a", lifecycle: "removed" }),
    seed("Old", { systemId: "a", modelRevisionId: "old" }), seed("Unresolved", { systemId: "a", needsReconciliation: true }), misplaced,
  ]) {
    expect(expectRefusal(await changeSystemRoutes(transfer(operation, first, reviewed)))).toBe("system_routes_changed");
  }
  expect(db.select().from(system).all()).toHaveLength(3);
  expect(db.select().from(system).all().every(row => row.updatedAtMs === 2)).toBe(true);
  expect(db.select().from(infraRoute).where(eq(infraRoute.id, first.id)).get()).toMatchObject({ systemId: "a", updatedAtMs: 2 });
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
  expect(db.select().from(auditLog).all()).toEqual([]);
});

it("moves all 200 reviewed routes at the limit and advances both system versions even after clock skew", async () => {
  const { db } = world.handle;
  addDestination();
  const ahead = Date.now() + 86_400_000;
  const routes = Array.from({ length: 200 }, (_, i) => ({ id: `run-${i}`, modelRevisionId: "rev", updatedAtMs: 2 }));
  writeTx(db, tx => {
    tx.update(system).set({ updatedAtMs: ahead }).where(eq(system.id, "a")).run();
    tx.insert(infraRoute).values(routes.map(row => ({ ...stamp, ...row, name: row.id, medium: "hot_water" as const, systemId: "a" }))).run();
    tx.insert(infraRoutePoint).values(routes.flatMap(row => [0, 1].map(seq => ({
      id: `${row.id}-${seq}`, routeId: row.id, seq, posX: seq, posY: 0, posZ: 1,
    })))).run();
  });
  const input = { ...transfer("move", ...routes), expectedSourceUpdatedAtMs: ahead };
  expect(unwrap(await changeSystemRoutes(input))).toEqual({ changedCount: 200 });
  for (const id of ["a", "c"]) expect(db.select().from(system).where(eq(system.id, id)).get()?.updatedAtMs).toBeGreaterThan(ahead);
  const moved = db.select().from(infraRoute).where(eq(infraRoute.systemId, "c")).all();
  expect(moved).toHaveLength(200);
  expect(moved.every(row => row.updatedAtMs > ahead)).toBe(true);
});

it("rolls back both systems, routes and audit if a transfer receipt fails", async () => {
  const { db, sqlite } = world.handle;
  addDestination();
  const first = seed("First", { systemId: "a" });
  const second = seed("Second", { systemId: "a" });
  const original = db.select().from(system).all();
  const routes = db.select().from(infraRoute).all();
  sqlite.exec("CREATE TEMP TRIGGER fail_transfer_receipt BEFORE INSERT ON idempotency_key BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  for (const operation of ["move", "split"] as const) {
    expect(expectRefusal(await changeSystemRoutes(transfer(operation, first, second)))).toBe("internal");
    expect(db.select().from(system).all()).toEqual(original);
    expect(db.select().from(infraRoute).all()).toEqual(routes);
    expect(db.select().from(idempotencyKey).all()).toEqual([]);
    expect(db.select().from(auditLog).all()).toEqual([]);
  }
});

it("groups only the reviewed runs by functional kind and confirms an interrupted setup once", async () => {
  const { db } = world.handle;
  const input = setup(setupRow("hot", "hot_water"), setupRow("air", "supply_air"), setupRow("cold", "cold_water", "planned"),
    setupRow("drain", "drain"), setupRow("exhaust", "extract_air"), setupRow("waste", "waste", "planned"));
  seed("unselected", { medium: "cold_water" });
  const before = db.select().from(infraRoute).all();
  const points = db.select().from(infraRoutePoint).all();
  const endpoints = db.select().from(infraEndpoint).all();
  vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Synthetic refresh failure"); });
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("internal");
  expect(db.select().from(system).all()).toHaveLength(5);
  auth.userId = seedUser(world.handle, { username: "other", name: "Other" }).id;
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("account_changed");
  auth.userId = "";
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("unauthorized");
  auth.userId = world.user.id;
  const saved = unwrap(await changeSystemRoutes(input));
  expect(saved).toEqual({ changedCount: 6, createdSystemIds: [expect.any(String), expect.any(String), expect.any(String)] });
  const [water, air, waste] = saved.createdSystemIds!;
  expect(db.select().from(system).all()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: water, name: "Water", kind: "water", status: "active" }),
    expect.objectContaining({ id: air, name: "Ventilation", kind: "ventilation", status: "active" }),
    expect.objectContaining({ id: waste, name: "Wastewater", kind: "wastewater", status: "active" }),
  ]));
  const owners = new Map([["hot", water], ["cold", water], ["air", air], ["exhaust", air], ["drain", waste], ["waste", waste]]);
  expect(db.select().from(infraRoute).all()).toEqual(before.map(row => row.id === "unselected" ? row : {
    ...row, systemId: owners.get(row.id), updatedBy: world.user.id, updatedAtMs: expect.any(Number),
  }));
  expect(db.select().from(infraRoutePoint).all()).toEqual(points);
  expect(db.select().from(infraEndpoint).all()).toEqual(endpoints);
  expect(db.select().from(systemAsset).all()).toEqual([]);
  expect(db.select().from(systemLocation).all()).toEqual([]);
  expect(expectRefusal(await changeSystemRoutes({ ...input, routes: input.routes.slice(1) }))).toBe("system_routes_changed");
  expect(db.select().from(idempotencyKey).all()).toHaveLength(1);
  const audit = db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all();
  expect(audit.filter(row => row.entityTable === "system")).toHaveLength(3);
  expect(audit.filter(row => row.entityTable === "infra_route")).toHaveLength(6);
});

function setupEquipment() {
  const { first, second, equipment } = reviewEquipment("fan");
  return {
    fan: { kind: "ventilation", ...equipment.rows.find(row => row.assetId === first)! },
    valve: { kind: "water", ...equipment.rows.find(row => row.assetId === second)! },
  };
}

function guidedReview() {
  const { first, second, equipment } = reviewEquipment("fan");
  const air = {
    key: "ventilation", name: "  Main air  ", equipment: equipment.rows.filter(row => row.assetId === first),
    routes: [setupRow("supply", "supply_air"), setupRow("exhaust", "extract_air", "planned")],
  };
  const water = {
    key: "water", name: "Fresh water", equipment: equipment.rows.filter(row => row.assetId === second), routes: [],
  };
  const drains = { key: "wastewater", name: "Drains", equipment: [], routes: [setupRow("drain", "drain")] };
  const input = {
    expectedAccountId: world.user.id, idempotencyKey: "house-guided-request", groups: [air, water, drains],
  };
  return { input, air, water, drains, first, second };
}

it("saves a reviewed mix of House equipment, routes and both once, even after losing the reply", async () => {
  const { db } = world.handle;
  const { input, air, water, drains, first, second } = guidedReview();
  const before = houseGroupCandidates(db);
  expect(before.find(row => row.id === second)?.status).toBe("planned");
  expect(before.find(row => row.id === first)?.status).toBe("installed");
  seed("unreviewed", { medium: "extract_air" });
  const untouched = () => ({
    assets: db.select().from(asset).all(), placements: db.select().from(assetPlacement).all(),
    points: db.select().from(infraRoutePoint).all(), ends: db.select().from(infraEndpoint).all(),
    places: db.select().from(systemLocation).all(),
  });
  const snapshot = untouched();
  const originalRoutes = db.select().from(infraRoute).all();
  vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Synthetic refresh failure"); });
  expect(expectRefusal(await saveHouseSetup(input))).toBe("internal");
  auth.userId = "";
  expect(expectRefusal(await saveHouseSetup(input))).toBe("unauthorized");
  auth.userId = seedUser(world.handle, { username: "other", name: "Other" }).id;
  expect(expectRefusal(await saveHouseSetup(input))).toBe("account_changed");
  auth.userId = world.user.id;
  const receipt = unwrap(await saveHouseSetup(input));
  expect(receipt.systems).toEqual([
    { id: expect.any(String), name: "Main air", unitCount: 1, routeCount: 2 },
    { id: expect.any(String), name: "Fresh water", unitCount: 1, routeCount: 0 },
    { id: expect.any(String), name: "Drains", unitCount: 0, routeCount: 1 },
  ]);
  const [airId, waterId, wasteId] = receipt.systems.map(row => row.id);
  expect(db.select().from(system).all()).toHaveLength(5);
  expect(new Set(db.select().from(systemAsset).all())).toEqual(new Set([
    { systemId: airId, assetId: first, role: null }, { systemId: waterId, assetId: second, role: null },
  ]));
  expect(db.select().from(infraRoute).all()).toEqual(originalRoutes.map(row => row.id === "unreviewed" ? row : {
    ...row, systemId: row.id === "drain" ? wasteId : airId, updatedAtMs: expect.any(Number), updatedBy: world.user.id,
  }));
  expect(untouched()).toEqual(snapshot);
  const audit = () => db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all();
  expect(audit().filter(row => row.entityTable === "system").map(row => row.summary).sort()).toEqual([
    "Created Drains with 1 route", "Created Fresh water with 1 unit", "Created Main air with 1 unit and 2 routes",
  ]);
  expect(audit()).toHaveLength(6);
  expect(db.select().from(idempotencyKey).get()?.key.startsWith(SYSTEM_ROUTES_RECEIPT_PREFIX)).toBe(true);

  writeTx(db, tx => tx.delete(systemAsset).where(eq(systemAsset.assetId, first)).run());
  runHousekeeping({ handle: world.handle, clock: { now: () => Date.now() + 2 * 86_400_000 }, checkpoint: false });
  expect(unwrap(await saveHouseSetup(input))).toEqual(receipt);
  expect(db.select().from(systemAsset).all()).toHaveLength(1);
  expect(expectRefusal(await saveHouseSetup({ ...input, groups: [{ ...air, name: "Other" }, water, drains] })))
    .toBe("system_request_conflict");
  expect(db.select().from(idempotencyKey).all()).toHaveLength(1);
  expect(audit()).toHaveLength(6);
});

it("rejects malformed or duplicate choices, conflicting names and a new active type across the entire review", async () => {
  const { db } = world.handle;
  const { input, air, water, drains } = guidedReview();
  const refuse = async (...groups: unknown[]) => expectRefusal(await saveHouseSetup({ ...input, groups }));
  for (const patch of [{ expectedAccountId: undefined }, { groups: [] }, { idempotencyKey: "" }]) {
    expect(expectRefusal(await saveHouseSetup({ ...input, ...patch }))).toBe("invalid_request");
  }
  for (const patch of [
    { key: "heating" }, { kind: "other" }, { name: "   " }, { name: "a".repeat(201) }, { routes: [], equipment: [] },
    { equipment: water.equipment }, { routes: drains.routes },
    { routes: [{ ...air.routes[0], lifecycle: "removed" }] },
    { routes: Array.from({ length: 200 }, (_, i) => ({ ...air.routes[0], id: String(i) })) },
    { equipment: Array.from({ length: 200 }, (_, i) => ({ ...air.equipment[0], assetId: String(i) })) },
  ]) expect(await refuse(water, drains, { ...air, ...patch })).toBe("invalid_request");
  expect(await refuse(air, { ...air, routes: [], equipment: water.equipment })).toBe("invalid_request");
  expect(await refuse(air, { ...water, name: " MAIN    AIR " })).toBe("system_name_taken");
  expect(await refuse({ ...air, name: "  HEATING " })).toBe("system_name_taken");
  expect(await refuse({ ...air, name: "Pää" }, { ...water, name: "Pa\u0308a\u0308" })).toBe("system_name_taken");
  writeTx(db, tx => tx.update(system).set({ name: "Fresh air", kind: "ventilation" }).where(eq(system.id, "a")).run());
  expect(await refuse(water, drains, air)).toBe("system_setup_conflict");
  expect(db.select().from(system).all()).toHaveLength(2);
  expect(db.select().from(systemAsset).all()).toEqual([]);
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
  expect(db.select().from(auditLog).all()).toEqual([]);
});

it("rechecks every selected route and unit against the right group before writing anything", async () => {
  const { db } = world.handle;
  const { input, water, air, drains, first, second } = guidedReview();
  const refuse = async (...groups: unknown[]) => expectRefusal(await saveHouseSetup({ ...input, groups }));
  expect(await refuse(water, { ...air, routes: drains.routes })).toBe("system_routes_changed");
  expect(await refuse(drains, { ...air, equipment: water.equipment })).toBe("house_group_changed");
  expect(await refuse(drains, { ...air, equipment: [{ assetId: first, reviewHash: "0".repeat(64) }] })).toBe("house_group_changed");
  for (const patch of [{ medium: "extract_air" }, { lifecycle: "planned" }, { modelRevisionId: "old" }, { updatedAtMs: 1 }]) {
    expect(await refuse(water, { ...air, routes: [{ ...air.routes[0], ...patch }] })).toBe("system_routes_changed");
  }
  writeTx(db, tx => tx.update(infraRoutePoint).set({ needsReconciliation: true }).where(eq(infraRoutePoint.id, "drain0")).run());
  expect(await refuse(air, water, drains)).toBe("system_routes_changed");
  writeTx(db, tx => tx.update(infraRoute).set({ systemId: "a" }).where(eq(infraRoute.id, "exhaust")).run());
  expect(await refuse(water, air)).toBe("system_routes_changed");
  writeTx(db, tx => tx.update(asset).set({ status: "installed" }).where(eq(asset.id, second)).run());
  expect(await refuse(water)).toBe("house_group_changed");
  writeTx(db, tx => tx.insert(systemAsset).values({ assetId: first, systemId: "a" }).run());
  expect(await refuse({ ...air, routes: [] })).toBe("house_group_changed");
  expect(db.select().from(system).all()).toHaveLength(2);
  expect(db.select().from(systemAsset).all()).toEqual([{ systemId: "a", assetId: first, role: null }]);
  expect(db.select().from(infraRoute).where(eq(infraRoute.id, "supply")).get()?.systemId).toBeNull();
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
  expect(db.select().from(auditLog).all()).toEqual([]);
});

it("allows 200 reviewed units plus 200 routes and keeps different groups of the same kind separate", async () => {
  const { db } = world.handle;
  const ids = Array.from({ length: 200 }, (_, i) => `unit-${i}`);
  const routes = ids.map(id => ({
    id: `run-${id}`, modelRevisionId: "rev", updatedAtMs: 2, medium: "hot_water" as const, lifecycle: "installed" as const,
  }));
  writeTx(db, tx => {
    tx.insert(system).values([
      { ...stamp, id: "panel", kind: "electrical", name: "Panel" },
      { ...stamp, id: "tools", kind: "other", name: "Tools" },
    ]).run();
    tx.insert(asset).values(ids.map(id => ({
      ...stamp, id, name: id, status: "installed" as const, category: "appliance" as const,
    }))).run();
    tx.insert(assetPlacement).values(ids.map((assetId, index) => ({
      ...stamp, id: "marker-" + assetId, assetId, modelRevisionId: "rev", modelNodeId: "r", posX: 1, posY: 1, posZ: 1,
      symbol: index < 100 ? "ceiling_lamp" : index < 175 ? "sensor" : "switch",
    }))).run();
    tx.insert(infraRoute).values(routes.map(row => ({ ...stamp, ...row, name: row.id }))).run();
    tx.insert(infraRoutePoint).values(routes.flatMap(row => [0, 1].map(seq => ({
      id: `${row.id}-${seq}`, routeId: row.id, seq, posX: seq, posY: 0, posZ: 1,
    })))).run();
  });
  const candidates = houseGroupCandidates(db);
  const equipment = (symbol: string) => candidates.filter(row => row.houseSymbol === symbol)
    .map(({ id, reviewHash }) => ({ assetId: id, reviewHash }));
  const groups = [
    { key: "lights", name: "Lamps", equipment: equipment("ceiling_lamp"), routes: [] },
    { key: "sensors", name: "Sensors", equipment: equipment("sensor"), routes: [] },
    { key: "controls", name: "Controls", equipment: equipment("switch"), routes: [] },
    { key: "water", name: "Water", equipment: [], routes },
  ];
  const request = { expectedAccountId: world.user.id, idempotencyKey: "large-house-review", groups };
  const result = unwrap(await saveHouseSetup(request));
  expect(result.systems.map(row => [row.unitCount, row.routeCount])).toEqual([[100, 0], [75, 0], [25, 0], [0, 200]]);
  for (const [index, saved] of result.systems.entries()) {
    const members = db.select().from(systemAsset).where(eq(systemAsset.systemId, saved.id)).all();
    expect(new Set(members.map(row => row.assetId))).toEqual(new Set(groups[index]!.equipment.map(row => row.assetId)));
    expect(db.select().from(infraRoute).where(eq(infraRoute.systemId, saved.id)).all()).toHaveLength(saved.routeCount);
  }
});

it("rolls back every guided system, link and audit if receipt storage fails", async () => {
  const { db, sqlite } = world.handle;
  const { input } = guidedReview();
  const before = db.select().from(infraRoute).all();
  sqlite.exec("CREATE TEMP TRIGGER fail_house_receipt BEFORE INSERT ON idempotency_key BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  expect(expectRefusal(await saveHouseSetup(input))).toBe("internal");
  expect(db.select().from(system).all()).toHaveLength(2);
  expect(db.select().from(infraRoute).all()).toEqual(before);
  expect(db.select().from(systemAsset).all()).toEqual([]);
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
  expect(db.select().from(auditLog).all()).toEqual([]);
});

it("adds only checked equipment to its own route group and confirms the same interrupted setup once", async () => {
  const { db } = world.handle;
  const { fan, valve } = setupEquipment();
  const input = {
    ...setup(setupRow("hot", "hot_water"), setupRow("air", "extract_air"), setupRow("waste", "waste", "planned")),
    equipment: [fan, valve],
  };
  const placements = db.select().from(assetPlacement).all();
  vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Synthetic refresh failure"); });
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("internal");
  const saved = unwrap(await changeSystemRoutes(input));
  expect(saved).toEqual({ changedCount: 3, createdSystemIds: [expect.any(String), expect.any(String), expect.any(String)], addedCount: 2 });
  const [water, air] = saved.createdSystemIds!;
  expect(new Set(db.select().from(systemAsset).all())).toEqual(new Set([
    { systemId: water, assetId: valve.assetId, role: null }, { systemId: air, assetId: fan.assetId, role: null },
  ]));
  expect(db.select().from(systemLocation).all()).toEqual([]);
  expect(db.select().from(assetPlacement).all()).toEqual(placements);
  const audit = db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all();
  expect(audit.filter(row => row.entityTable === "system").map(row => row.summary).sort()).toEqual([
    "Created Ventilation with 1 route and 1 unit", "Created Wastewater with 1 route", "Created Water with 1 route and 1 unit",
  ]);
  writeTx(db, tx => tx.delete(systemAsset).where(eq(systemAsset.assetId, fan.assetId)).run());
  expect(unwrap(await changeSystemRoutes(input))).toEqual(saved);
  expect(db.select().from(systemAsset).all()).toEqual([{ systemId: water, assetId: valve.assetId, role: null }]);
  expect(expectRefusal(await changeSystemRoutes({ ...input, equipment: [valve] }))).toBe("system_routes_changed");
  expect(db.select().from(idempotencyKey).all()).toHaveLength(1);
});

it("refuses duplicate, oversized, mismatched and stale setup choices without partially linking systems", async () => {
  const { db } = world.handle;
  const { fan, valve } = setupEquipment();
  const input = setup(setupRow("pipe", "cold_water"), setupRow("duct", "supply_air"));
  for (const equipment of [
    [], [fan, { ...fan, kind: "water" }], [{ ...fan, kind: "networking" }],
    Array.from({ length: 4 }, (_, i) => ({ ...valve, assetId: String(i) })),
  ]) expect(expectRefusal(await changeSystemRoutes({ ...input, equipment }))).toBe("invalid_request");
  for (const equipment of [[{ ...valve, kind: "ventilation" }], [fan, { ...valve, reviewHash: "0".repeat(64) }]]) {
    expect(expectRefusal(await changeSystemRoutes({ ...input, equipment }))).toBe("house_group_changed");
  }
  writeTx(db, tx => tx.insert(systemAsset).values({ systemId: "a", assetId: fan.assetId }).run());
  expect(expectRefusal(await changeSystemRoutes({ ...input, equipment: [valve, fan] }))).toBe("house_group_changed");
  expect(db.select().from(system).all()).toHaveLength(2);
  expect(db.select().from(systemAsset).all()).toEqual([{ systemId: "a", assetId: fan.assetId, role: null }]);
  expect(db.select().from(infraRoute).all().every(row => row.systemId === null)).toBe(true);
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
  expect(db.select().from(auditLog).all()).toEqual([]);
});

it("refuses a conflicting active name or kind but permits a single group after decommissioning", async () => {
  const { db } = world.handle;
  const network = setupRow("fibre", "fiber");
  const input = setup(setupRow("air", "extract_air"), network);
  for (const patch of [{ name: "  NETworking ", kind: "other" }, { name: "LAN", kind: "networking" }] as const) {
    writeTx(db, tx => tx.update(system).set(patch).where(eq(system.id, "a")).run());
    expect(expectRefusal(await changeSystemRoutes(input))).toBe("system_setup_conflict");
    expect(db.select().from(system).all()).toHaveLength(2);
    expect(db.select().from(infraRoute).all().every(row => row.systemId === null)).toBe(true);
    expect(db.select().from(idempotencyKey).all()).toEqual([]);
  }
  writeTx(db, tx => tx.update(system).set({ status: "decommissioned" }).where(eq(system.id, "a")).run());
  const saved = unwrap(await changeSystemRoutes(setup(network)));
  expect(saved).toEqual({ changedCount: 1, createdSystemIds: [expect.any(String)] });
  expect(db.select().from(system).where(eq(system.id, saved.createdSystemIds![0]!)).get())
    .toMatchObject({ name: "Networking", kind: "networking" });
});

it("validates the complete setup and refuses unreviewed route changes", async () => {
  const { db } = world.handle;
  const first = setupRow("air", "extract_air");
  const row = setupRow("pipe", "cold_water");
  const input = setup(first, row);
  for (const patch of [
    { routes: [] }, { routes: [row, row] }, { routes: Array.from({ length: 201 }, (_, i) => ({ ...row, id: String(i) })) },
    { routes: [{ ...row, medium: "gas" }] }, { routes: [{ ...row, medium: "unknown" }] },
    { routes: [{ ...row, lifecycle: "removed" }] }, { routes: [{ ...row, systemId: "a" }] },
    { expectedAccountId: undefined }, { equipment: {} }, { name: "Guess" },
  ]) expect(expectRefusal(await changeSystemRoutes({ ...input, ...patch }))).toBe("invalid_request");
  for (const patch of [{ lifecycle: "planned" }, { medium: "hot_water" }, { updatedAtMs: 1 }, { modelRevisionId: "old" }]) {
    expect(expectRefusal(await changeSystemRoutes({ ...input, routes: [first, { ...row, ...patch }] }))).toBe("system_routes_changed");
  }
  writeTx(db, tx => tx.update(infraRoutePoint).set({ needsReconciliation: true }).where(eq(infraRoutePoint.id, "pipe0")).run());
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("system_routes_changed");
  writeTx(db, tx => {
    tx.update(infraRoutePoint).set({ needsReconciliation: false }).where(eq(infraRoutePoint.id, "pipe0")).run();
    tx.update(infraRoute).set({ systemId: "b" }).where(eq(infraRoute.id, "pipe")).run();
  });
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("system_routes_changed");
  expect(db.select().from(infraRoute).where(eq(infraRoute.id, "pipe")).get()?.systemId).toBe("b");
  expect(db.select().from(infraRoute).where(eq(infraRoute.id, "air")).get()?.systemId).toBeNull();
  expect(db.select().from(system).all()).toHaveLength(2);
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
  expect(db.select().from(auditLog).all()).toEqual([]);
});

it("rolls back earlier groups and audit rows if a later setup group fails to save", async () => {
  const { db, sqlite } = world.handle;
  const input = { ...setup(setupRow("pipe", "cold_water"), setupRow("duct", "supply_air")), equipment: [setupEquipment().valve] };
  sqlite.exec("CREATE TEMP TRIGGER fail_second_group BEFORE INSERT ON system WHEN NEW.kind = 'ventilation' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("internal");
  expect(db.select().from(system).all()).toHaveLength(2);
  expect(db.select().from(systemAsset).all()).toEqual([]);
  expect(db.select().from(infraRoute).all().every(row => row.systemId === null)).toBe(true);
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
  expect(db.select().from(auditLog).all()).toEqual([]);
});

it("shows verified choices in point order and keeps unavailable links visible when the map changes", () => {
  const { db } = world.handle;
  seed("Live");
  seed("Plan", { lifecycle: "planned", medium: "electricity" });
  seed("Retained", { lifecycle: "removed", removedOn: "2026-03-01", systemId: "a" });
  seed("Old model", { modelRevisionId: "old", systemId: "b" });
  seed("Unlinked history", { lifecycle: "removed" });
  seed("Needs review", { needsReconciliation: true });
  seed("Missing surface", { offsetSurfaceId: "r" });
  seed("Short");
  writeTx(db, tx => tx.delete(infraRoutePoint).where(eq(infraRoutePoint.routeId, "Short")).run());
  expect(listSystemRoutes(db)).toMatchObject([
    { id: "Live", available: true, lengthM: 3, places: ["Hall · Lower", "Lower", "Hall · Lower"], endpoints: ["Pump", "Meter"],
      isEstimated: true, certainty: "inferred", nominalSize: "DN20" },
    { id: "Old model", available: false, systemId: "b", places: [], lengthM: null },
    { id: "Plan", available: true, lifecycle: "planned" },
    { id: "Retained", available: false, systemId: "a", lengthM: null },
  ]);
  writeTx(db, tx => tx.update(infraRoutePoint).set({ floorId: null, modelNodeId: null, posY: 2, posZ: 3 })
    .where(eq(infraRoutePoint.id, "Live2")).run());
  expect(listSystemRoutes(db)[0]).toMatchObject({
    places: ["Hall · Lower", "Location not recorded", "Hall · Lower"],
    lengthM: expect.closeTo(1 + 2 * Math.sqrt(3), 9),
  });
  writeTx(db, tx => tx.update(householdSetting).set({ currentModelId: "other" }).run());
  expect(listSystemRoutes(db).map(row => row.id)).toEqual(["Old model", "Retained"]);
});

it("finds linked and unassigned routes across rooms, levels, media and endpoints without a House visit", () => {
  const { db } = world.handle;
  seed("loop:a", { name: "Lämpöpiiri", systemId: "a" });
  seed("future", { name: "Lämpöpiiri", medium: "extract_air", lifecycle: "planned" });
  writeTx(db, tx => {
    tx.insert(modelNode).values({ id: "middle", revisionId: "rev", nodeId: "m", kind: "room",
      name: "Käytävä", parentNodeId: "f" }).run();
    tx.update(infraRoutePoint).set({ roomId: "m", modelNodeId: "m" }).where(eq(infraRoutePoint.id, "loop:a2")).run();
    tx.update(infraEndpoint).set({ name: "Mätare" }).where(eq(infraEndpoint.id, "end")).run();
  });
  const routes = (q: string) => searchRecords(db, q, { kind: "routes" });
  expect(routes("matare lower KAYTAVA DN20 lampo pump water pipes")).toMatchObject([{
    label: "Routes", kind: "routes", hasMore: false,
    hits: [{ id: "loop:a", label: "Lämpöpiiri", href: "/equipment/systems?route=loop%3Aa",
      secondary: expect.stringContaining("Käytävä"),
      alternate: { text: "Locate", href: "/house?sel=route%3Aloop%3Aa", label: expect.stringContaining("Käytävä") } }],
  }]);
  expect(routes("matare lampo installed")[0]?.hits[0]?.secondary).toContain("Mätare");
  expect(routes("hall ventilation planned lampo")[0]?.hits).toEqual([{
    id: "future", label: "Lämpöpiiri", href: "/equipment/systems?route=future",
    secondary: expect.stringContaining("Extract air · DN20 · Planned"),
    alternate: { text: "Locate", href: "/house?sel=route%3Afuture",
      label: expect.stringContaining("Locate Lämpöpiiri in House · Extract air · DN20 · Planned") },
  }]);
  expect(routes("hall original")).toEqual([]);
  expect(routes("extract heating")).toEqual([]);
});

it("keeps historical, unresolved and invalid route links out of search and ignores missing place labels", () => {
  const { db } = world.handle;
  const name = "Test run";
  seed("current", { name });
  seed("retired", { name, lifecycle: "removed", removedOn: "2026-03-01", systemId: "a" });
  seed("old", { name, modelRevisionId: "old", systemId: "b" });
  seed("review", { name, needsReconciliation: true });
  seed("surface", { name, offsetSurfaceId: "r", systemId: "a" });
  seed("invalid id", { name });
  seed("x".repeat(65), { name });
  writeTx(db, tx => tx.update(infraRoutePoint).set({ floorId: null, modelNodeId: null, roomId: null }).run());
  const routes = (q: string) => searchRecords(db, q, { kind: "routes" });
  expect(routes(name)[0]?.hits.map(hit => hit.id)).toEqual(["current"]);
  expect(routes("location")).toEqual([]);
  expect(routes("not recorded")).toEqual([]);
  expect(routes("\u0301\u0300")).toEqual([]);
  writeTx(db, tx => tx.update(householdSetting).set({ currentModelRevisionId: null }).run());
  expect(routes(name)).toEqual([]);
});

it("keeps catalogue references searchable across different stages and filtered results", () => {
  const { db } = world.handle;
  const name = "Side loop";
  seed("loop-1234abcd", { name });
  seed("loop-5678efab", { name, lifecycle: "planned", systemId: "a" });
  const routes = (q: string) => searchRecords(db, q, { kind: "routes" })[0]?.hits ?? [];
  expect(routes("loop installed")).toMatchObject([{
    id: "loop-1234abcd", secondary: expect.stringContaining("Ref …1234abcd"),
    alternate: { label: expect.stringContaining("Ref …1234abcd") },
  }]);
  for (const query of ["Ref …5678efab", "REF 5678EFAB", "…5678efab", "5678efab", "loop 5678efab planned"]) {
    expect(routes(query)).toMatchObject([{
      id: "loop-5678efab", secondary: expect.stringContaining("Ref …5678efab"),
      href: "/equipment/systems?route=loop-5678efab",
      alternate: { label: expect.stringContaining("Ref …5678efab"), href: "/house?sel=route%3Aloop-5678efab" },
    }]);
  }
  expect(routes("installed Ref …5678efab")).toEqual([]);
});

it("also distinguishes accent-equivalent runs while searching by their displayed reference", () => {
  seed("first", { name: "Side loop" });
  seed("second", { name: "Síde loop" });
  const routes = (q: string) => searchRecords(world.handle.db, q, { kind: "routes" })[0]?.hits ?? [];
  expect(routes("side loop").map(hit => hit.secondary)).toEqual([
    expect.stringContaining("Ref first"), expect.stringContaining("Ref second"),
  ]);
  expect(routes("Ref second")).toMatchObject([{ id: "second" }]);
});

it("ranks exact names first, distinguishes twins across pages and batches route reads", () => {
  const { db, sqlite } = world.handle;
  for (let index = 0; index < 24; index++) seed(`row-${index}`, { name: "A side loop" });
  seed("twin-a-00000000", { name: "Síde loop" });
  seed("twin-b-00000000", { name: "Síde loop" });
  const page = (offset: number, limit = 1) => searchRecords(db, " SIDE   loop ", { kind: "routes", offset, limit })[0];
  const prepare = vi.spyOn(sqlite, "prepare");
  try {
    expect(page(0)).toMatchObject({ hasMore: true, hits: [{
      id: "twin-a-00000000", secondary: expect.stringContaining("twin-a"),
      alternate: { href: "/house?sel=route%3Atwin-a-00000000", label: expect.stringContaining("Ref twin-a-00000000") },
    }] });
    expect(prepare.mock.calls.filter(([statement]) => /^select/i.test(statement)).length).toBeLessThanOrEqual(5);
  } finally {
    prepare.mockRestore();
  }
  expect(page(1)).toMatchObject({ hasMore: true, hits: [{
    id: "twin-b-00000000", secondary: expect.stringContaining("twin-b"),
    alternate: { href: "/house?sel=route%3Atwin-b-00000000", label: expect.stringContaining("Ref twin-b-00000000") },
  }] });
  const last = page(2, 24);
  expect(last?.hasMore).toBe(false);
  expect(new Set(last?.hits.map(hit => hit.id)).size).toBe(24);
  expect(page(26)).toBeUndefined();
  expect(searchRecords(db, "Ref twin-b-00000000", { kind: "routes" })[0]?.hits)
    .toMatchObject([{ id: "twin-b-00000000" }]);
});

it("links a reviewed batch once, preserving path data and refusing a replay after sign-out", async () => {
  const { db } = world.handle;
  const input = change(seed("Pipe"), seed("Power", { lifecycle: "planned", medium: "electricity" }));
  const geometry = db.select().from(infraRoutePoint).all();
  const before = db.select().from(infraRoute).all();
  expect(unwrap(await changeSystemRoutes(input))).toEqual({ changedCount: 2 });
  const after = db.select().from(infraRoute).all();
  expect(after).toEqual(before.map(row => ({ ...row, systemId: "a", updatedBy: world.user.id, updatedAtMs: expect.any(Number) })));
  expect(after[0]!.updatedAtMs).toBeGreaterThan(2);
  expect(db.select().from(infraRoutePoint).all()).toEqual(geometry);
  expect(unwrap(await changeSystemRoutes(input))).toEqual({ changedCount: 2 });
  expect(db.select().from(infraRoute).all()).toEqual(after);
  expect(db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all()).toHaveLength(2);
  const receipts = db.select().from(idempotencyKey).all();
  expect(receipts).toHaveLength(1);
  expect(expectRefusal(await addSystemMembers({
    idempotencyKey: receipts[0]!.key, assetIds: ["unknown"], systemId: "a",
  }))).toBe("invalid_request");
  expect(expectRefusal(await changeSystemRoutes({ ...input, operation: "unlink" }))).toBe("system_routes_changed");
  auth.userId = "";
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("unauthorized");
});

it("checks the original account for route-only saves and confirms a lost reply after cleanup", async () => {
  const { db } = world.handle;
  const expectedAccountId = world.user.id;
  const peer = seedUser(world.handle, { username: "other", name: "Other" });
  const route = seed("Pipe");
  const input = { ...change(route), expectedAccountId };
  auth.userId = peer.id;
  for (const review of [input, { ...input, operation: "unlink" }, { ...create(route), expectedAccountId }]) {
    expect(expectRefusal(await changeSystemRoutes(review))).toBe("account_changed");
  }
  expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
  expect(db.select().from(infraRoute).get()?.systemId).toBeNull();
  auth.userId = expectedAccountId;
  vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Synthetic refresh failure"); });
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("internal");
  const row = db.select().from(infraRoute).get()!;
  expect(row.systemId).toBe("a");
  const clock = { now: () => row.updatedAtMs + 2 * 86_400_000 };
  runHousekeeping({ handle: world.handle, clock, checkpoint: false });
  auth.userId = peer.id;
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("account_changed");
  auth.userId = expectedAccountId;
  expect(unwrap(await changeSystemRoutes(input))).toEqual({ changedCount: 1 });
  expect(db.select().from(infraRoute).all()).toEqual([row]);
  expect(db.select().from(auditLog).all()).toHaveLength(1);
});

it("still confirms receipts from before route-based creation even after the reviewed rows changed", async () => {
  const { db } = world.handle;
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const reviewed = seed("Pipe", { systemId: "a" });
  const userId = world.user.id;
  const key = SYSTEM_ROUTES_RECEIPT_PREFIX + digest([userId, "test-request"]);
  const payload = digest({ systemId: "a", expectedSystemUpdatedAtMs: 2, operation: "link", routes: [reviewed] });
  writeTx(db, tx => tx.insert(idempotencyKey).values({
    key, userId, createdAtMs: Date.now(), responseJson: JSON.stringify({ payload, changedCount: 1 }),
  }).run());
  expect(unwrap(await changeSystemRoutes(change(reviewed)))).toEqual({ changedCount: 1 });
  expect(db.select().from(auditLog).all()).toEqual([]);
});

it("confirms route-only creation receipts saved before the optional equipment review", async () => {
  const { db } = world.handle;
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const input = create(seed("Pipe", { systemId: "a" }));
  const userId = world.user.id;
  const key = SYSTEM_ROUTES_RECEIPT_PREFIX + digest([userId, input.idempotencyKey]);
  const payload = digest({ operation: "create", name: "Lower heating", kind: "heating", routes: input.routes });
  const receipt = { changedCount: 1, createdSystemId: "a" };
  writeTx(db, tx => tx.insert(idempotencyKey).values({
    key, userId, createdAtMs: Date.now(), responseJson: JSON.stringify({ payload, ...receipt }),
  }).run());
  expect(unwrap(await changeSystemRoutes(input))).toEqual(receipt);
  expect(db.select().from(auditLog).all()).toEqual([]);
});

it("creates and confirms one active system with only the reviewed routes and no guessed members or rooms", async () => {
  const { db } = world.handle;
  const input = create(seed("Pipe"), seed("Extension", { lifecycle: "planned" }));
  seed("Other");
  const routes = db.select().from(infraRoute).all();
  const points = db.select().from(infraRoutePoint).all();
  const endpoints = db.select().from(infraEndpoint).all();
  vi.mocked(revalidatePath).mockClear();
  const saved = unwrap(await changeSystemRoutes(input));
  expect(saved).toEqual({ changedCount: 2, createdSystemId: expect.any(String) });
  const id = saved.createdSystemId!;
  const target = db.select().from(system).where(eq(system.id, id)).get()!;
  expect(target).toMatchObject({
    name: "Lower heating", status: "active", kind: "heating", createdBy: world.user.id, updatedBy: world.user.id,
  });
  expect(db.select().from(systemAsset).all()).toEqual([]);
  expect(db.select().from(systemLocation).all()).toEqual([]);
  expect(db.select().from(infraRoute).all()).toEqual(routes.map(row => row.id === "Other" ? row : {
    ...row, systemId: id, updatedBy: world.user.id, updatedAtMs: target.updatedAtMs,
  }));
  expect(db.select().from(infraRoutePoint).all()).toEqual(points);
  expect(db.select().from(infraEndpoint).all()).toEqual(endpoints);
  for (const path of ["/house", "/equipment", "/equipment/systems"]) expect(revalidatePath).toHaveBeenCalledWith(path);

  // A lost response can be confirmed even after another edit. Never recreate or undo that edit.
  writeTx(db, tx => tx.update(system).set({ name: "Renamed", updatedAtMs: target.updatedAtMs + 1 }).where(eq(system.id, id)).run());
  expect(unwrap(await changeSystemRoutes(input))).toEqual(saved);
  expect(db.select().from(system).where(eq(system.id, id)).get()?.name).toBe("Renamed");
  expect(db.select().from(system).all()).toHaveLength(3);
  expect(db.select().from(idempotencyKey).all()).toHaveLength(1);
  const audit = db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all();
  expect(audit).toHaveLength(3);
  expect(audit).toContainEqual(expect.objectContaining({ entityTable: "system", entityId: id, action: "created" }));
  for (const route of input.routes) expect(audit).toContainEqual(expect.objectContaining({
    entityTable: "infra_route", entityId: route.id, action: "updated", changesJson: JSON.stringify({ systemId: [null, id] }),
  }));
  for (const patch of [{ name: "Alternative" }, { kind: "other" }, { routes: input.routes.slice(0, 1) }]) {
    expect(expectRefusal(await changeSystemRoutes({ ...input, ...patch }))).toBe("system_routes_changed");
  }
  auth.userId = seedUser(world.handle, { username: "other", name: "Other" }).id;
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("system_routes_changed");
  auth.userId = "";
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("unauthorized");
});

function reviewEquipment(firstSymbol: "radiator" | "fan" = "radiator") {
  const { db } = world.handle;
  const first = seedAsset(world, { name: firstSymbol === "fan" ? "Fan" : "Radiator" });
  const second = seedAsset(world, { name: "Valve", status: "planned" });
  const other = seedAsset(world, { name: "Spare valve" });
  writeTx(db, tx => tx.insert(assetPlacement).values([first, second, other].map((assetId, index) => ({
    id: `marker-${index}`, assetId, modelRevisionId: "rev", modelNodeId: "r", ...stamp,
    posX: index, posY: 1, posZ: 1, symbol: index === 0 ? firstSymbol : "valve",
  }))).run());
  const rows = houseGroupCandidates(db).filter(row => row.id !== other)
    .map(({ id, reviewHash }) => ({ assetId: id, reviewHash }));
  expect(rows).toHaveLength(2);
  return { first, second, equipment: { accountId: world.user.id, rows } };
}

it("saves only the chosen House equipment with the routes and confirms the same selection once", async () => {
  const { db } = world.handle;
  const { first, second, equipment } = reviewEquipment();
  const input = { ...create(seed("Pipe"), seed("Return", { lifecycle: "planned" })), equipment };
  const placements = db.select().from(assetPlacement).all();
  const saved = unwrap(await changeSystemRoutes(input));
  expect(saved).toEqual({ changedCount: 2, createdSystemId: expect.any(String), addedCount: 2 });
  const systemId = saved.createdSystemId!;
  expect(new Set(db.select().from(systemAsset).all())).toEqual(new Set([
    { systemId, assetId: first, role: null }, { systemId, assetId: second, role: null },
  ]));
  expect(db.select().from(systemLocation).all()).toEqual([]);
  expect(db.select().from(infraRoute).all().map(row => row.systemId)).toEqual([systemId, systemId]);
  expect(db.select().from(assetPlacement).all()).toEqual(placements);
  writeTx(db, tx => tx.delete(systemAsset).where(eq(systemAsset.assetId, first)).run());
  expect(unwrap(await changeSystemRoutes(input))).toEqual(saved);
  expect(db.select().from(systemAsset).all()).toEqual([{ systemId, assetId: second, role: null }]);
  expect(db.select().from(idempotencyKey).all()).toHaveLength(1);
  const audit = db.select().from(auditLog).where(eq(auditLog.requestId, input.idempotencyKey)).all();
  expect(audit).toHaveLength(3);
  expect(audit).toContainEqual(expect.objectContaining({ entityTable: "system", entityId: systemId,
    action: "created", summary: "Created Lower heating with 2 routes and 2 units" }));
  for (const changed of [undefined, { ...equipment, rows: equipment.rows.slice(1) }]) {
    expect(expectRefusal(await changeSystemRoutes({ ...input, equipment: changed }))).toBe("system_routes_changed");
  }
  auth.userId = seedUser(world.handle, { username: "other", name: "Other" }).id;
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("account_changed");
});

it.each(["name", "symbol", "membership", "route"])("refuses the whole combined review after a change to a %s", async change => {
  const { db } = world.handle;
  const { second, equipment } = reviewEquipment();
  const input = { ...create(seed("Free"), seed("Return")), equipment };
  writeTx(db, tx => {
    if (change === "name") tx.update(asset).set({ name: "Moved" }).where(eq(asset.id, second)).run();
    if (change === "symbol") tx.update(assetPlacement).set({ symbol: "water_tap" }).where(eq(assetPlacement.assetId, second)).run();
    if (change === "membership") tx.insert(systemAsset).values({ systemId: "a", assetId: second }).run();
    if (change === "route") tx.update(infraRoute).set({ systemId: "a" }).where(eq(infraRoute.id, "Return")).run();
  });
  const members = db.select().from(systemAsset).all();
  const routes = db.select().from(infraRoute).all();
  expect(expectRefusal(await changeSystemRoutes(input))).toBe(change === "route" ? "system_routes_changed" : "house_group_changed");
  expect(db.select().from(systemAsset).all()).toEqual(members);
  expect(db.select().from(infraRoute).all()).toEqual(routes);
  expect(db.select().from(system).all()).toHaveLength(2);
  expect(db.select().from(auditLog).all()).toEqual([]);
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
});

it("validates the equipment batch and rolls back both kinds of links if the receipt fails", async () => {
  const { db, sqlite } = world.handle;
  const { equipment } = reviewEquipment();
  const pipe = seed("Pipe");
  const input = { ...create(pipe), equipment };
  const first = equipment.rows[0]!;
  const second = equipment.rows[1]!;
  for (const rows of [[], [first, first], Array.from({ length: 201 }, (_, i) => ({ ...first, assetId: String(i) }))]) {
    expect(expectRefusal(await changeSystemRoutes({ ...input, equipment: { ...equipment, rows } }))).toBe("invalid_request");
  }
  expect(expectRefusal(await changeSystemRoutes({ ...change(pipe), equipment }))).toBe("invalid_request");
  expect(expectRefusal(await changeSystemRoutes({ ...input, equipment: {
    ...equipment, rows: [{ ...first, reviewHash: second.reviewHash }],
  } }))).toBe("house_group_changed");
  sqlite.exec("CREATE TEMP TRIGGER fail_route_receipt BEFORE INSERT ON idempotency_key BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  expect(expectRefusal(await changeSystemRoutes(input))).toBe("internal");
  expect(db.select().from(system).all()).toHaveLength(2);
  expect(db.select().from(systemAsset).all()).toEqual([]);
  expect(db.select().from(infraRoute).get()?.systemId).toBeNull();
  expect(db.select().from(auditLog).all()).toEqual([]);
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
});

it("rejects malformed or ambiguous creates and never substitutes an existing active system", async () => {
  const { db } = world.handle;
  const input = create(seed("Pipe"));
  for (const patch of [{ name: "  " }, { name: "a".repeat(201) }, { kind: "invalid" }, { systemId: "a" },
    { status: "decommissioned" }, { operation: "link" }]) {
    expect(expectRefusal(await changeSystemRoutes({ ...input, ...patch }))).toBe("invalid_request");
  }
  expect(expectRefusal(await changeSystemRoutes({ ...input, name: "  HEATING " }))).toBe("system_name_taken");
  expect(db.select().from(infraRoute).get()?.systemId).toBeNull();
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
  const saved = unwrap(await changeSystemRoutes({ ...input, name: "Retired" }));
  expect(saved.createdSystemId).not.toBe("b");
  expect(db.select().from(system).where(eq(system.id, "b")).get()?.status).toBe("decommissioned");
});

it("accepts only one concurrent create for equivalent active names, even with separate routes and keys", async () => {
  const { db } = world.handle;
  const first = { ...create(seed("First")), name: "Lämpö pumppu" };
  const second = { ...create(seed("Second")), name: "  LÄMPÖ   PUMPPU ", idempotencyKey: "other-request" };
  const results = await Promise.all([changeSystemRoutes(first), changeSystemRoutes(second)]);
  expect(results.filter(result => result.ok)).toHaveLength(1);
  expect(results).toContainEqual(expect.objectContaining({ ok: false, error: "system_name_taken" }));
  expect(db.select().from(system).all()).toHaveLength(3);
  expect(db.select().from(infraRoute).all().filter(row => row.systemId !== null)).toHaveLength(1);
  expect(db.select().from(idempotencyKey).all()).toHaveLength(1);
});

it("rejects the whole batch when a reviewed run, its revision, or its assignment has changed", async () => {
  const { db } = world.handle;
  const first = seed("First");
  const second = seed("Second");
  for (const reviewed of [
    { ...second, updatedAtMs: 1 }, { ...second, modelRevisionId: "old" }, { ...second, id: "missing" },
    seed("Assigned", { systemId: "b" }), seed("Removed", { lifecycle: "removed" }), seed("Old", { modelRevisionId: "old" }),
  ]) {
    expect(expectRefusal(await changeSystemRoutes(change(first, reviewed)))).toBe("system_routes_changed");
    expect(expectRefusal(await changeSystemRoutes(create(first, reviewed)))).toBe("system_routes_changed");
  }
  for (const patch of [
    { roomId: "f" }, { floorId: "r" }, { modelNodeId: "lost" }, { needsReconciliation: true },
  ]) {
    writeTx(db, tx => tx.update(infraRoutePoint).set({ roomId: "r", floorId: "f", modelNodeId: "r", ...patch })
      .where(eq(infraRoutePoint.id, "Second0")).run());
    expect(expectRefusal(await changeSystemRoutes(change(first, second)))).toBe("system_routes_changed");
    expect(expectRefusal(await changeSystemRoutes(create(first, second)))).toBe("system_routes_changed");
  }
  writeTx(db, tx => tx.update(infraEndpoint).set({ needsReconciliation: true }).where(eq(infraEndpoint.id, "start")).run());
  expect(expectRefusal(await changeSystemRoutes(change(first)))).toBe("system_routes_changed");
  expect(expectRefusal(await changeSystemRoutes(create(first)))).toBe("system_routes_changed");
  expect(db.select().from(system).all()).toHaveLength(2);
  expect(db.select().from(auditLog).where(eq(auditLog.requestId, "create-request")).all()).toEqual([]);
  expect(db.select().from(infraRoute).where(eq(infraRoute.id, "First")).get()?.systemId).toBeNull();
  expect(db.select().from(system).where(eq(system.id, "a")).get()?.updatedAtMs).toBe(2);
  expect(db.select().from(idempotencyKey).all()).toEqual([]);
  expect(db.select().from(auditLog).where(eq(auditLog.requestId, "test-request")).all()).toEqual([]);
});

it("allows only explicit versioned corrections on a decommissioned system, keeping removal history intact", async () => {
  const { db } = world.handle;
  const removed = seed("Removed", { lifecycle: "removed", removedOn: "2026-03-01", systemId: "b" });
  const stale = seed("Stale", { modelRevisionId: "old", systemId: "b" });
  const unlink = { ...change(removed, stale), operation: "unlink" };
  expect(expectRefusal(await changeSystemRoutes(unlink))).toBe("system_routes_changed");
  expect(expectRefusal(await changeSystemRoutes({ ...change(seed("Free")), systemId: "b" }))).toBe("system_changed");
  expect(expectRefusal(await changeSystemRoutes({ ...unlink, systemId: "b", expectedSystemUpdatedAtMs: 1 }))).toBe("system_changed");
  expect(unwrap(await changeSystemRoutes({ ...unlink, systemId: "b" }))).toEqual({ changedCount: 2 });
  expect(db.select().from(infraRoute).where(eq(infraRoute.id, "Removed")).get())
    .toMatchObject({ lifecycle: "removed", removedOn: "2026-03-01", systemId: null });
  expect(db.select().from(infraRoute).where(eq(infraRoute.id, "Stale")).get())
    .toMatchObject({ modelRevisionId: "old", systemId: null });
});

it("validates the batch size and route identities before writing", async () => {
  const row = seed("A");
  for (const routes of [[], [row, row], Array.from({ length: 201 }, (_, i) => ({ ...row, id: String(i) }))]) {
    expect(expectRefusal(await changeSystemRoutes(change(...routes)))).toBe("invalid_request");
    expect(expectRefusal(await changeSystemRoutes(create(...routes)))).toBe("invalid_request");
  }
});
