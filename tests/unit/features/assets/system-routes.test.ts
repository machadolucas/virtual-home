import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import {
  auditLog, householdSetting, idempotencyKey, infraEndpoint, infraRoute, infraRoutePoint,
  location, modelNode, modelRevision, system,
} from "@/db/schema";
import { changeSystemRoutes } from "@/server/actions/assets/systemRoutes";
import { addSystemMembers } from "@/server/actions/assets/systems";
import { listSystemRoutes } from "@/server/queries/assets/systemRoutes";
import { expectRefusal, makeWorld, teardown, unwrap, type World } from "../inventory/actionSetup";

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

it("rejects the whole batch when a reviewed run, its revision, or its assignment has changed", async () => {
  const { db } = world.handle;
  const first = seed("First");
  const second = seed("Second");
  for (const reviewed of [
    { ...second, updatedAtMs: 1 }, { ...second, modelRevisionId: "old" }, { ...second, id: "missing" },
    seed("Assigned", { systemId: "b" }), seed("Removed", { lifecycle: "removed" }), seed("Old", { modelRevisionId: "old" }),
  ]) {
    expect(expectRefusal(await changeSystemRoutes(change(first, reviewed)))).toBe("system_routes_changed");
  }
  for (const patch of [
    { roomId: "f" }, { floorId: "r" }, { modelNodeId: "lost" }, { needsReconciliation: true },
  ]) {
    writeTx(db, tx => tx.update(infraRoutePoint).set({ roomId: "r", floorId: "f", modelNodeId: "r", ...patch })
      .where(eq(infraRoutePoint.id, "Second0")).run());
    expect(expectRefusal(await changeSystemRoutes(change(first, second)))).toBe("system_routes_changed");
  }
  writeTx(db, tx => tx.update(infraEndpoint).set({ needsReconciliation: true }).where(eq(infraEndpoint.id, "start")).run());
  expect(expectRefusal(await changeSystemRoutes(change(first)))).toBe("system_routes_changed");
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
  }
});
