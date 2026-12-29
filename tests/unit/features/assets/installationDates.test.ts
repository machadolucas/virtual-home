import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import {
  asset, assetPlacement, auditLog, completion, householdSetting, idempotencyKey,
  maintenanceOccurrence, maintenancePlan, modelNode, modelRevision,
} from "@/db/schema";
import { exactInstallationDay } from "@/domain/installationDate";
import { systemClock } from "@/domain/time";
import { installationDateLabel } from "@/features/assets/installationDate";
import { fillInstallationDates } from "@/server/actions/assets/installationDates";
import { listEquipment } from "@/server/queries/assets/list";
import { expectRefusal, makeWorld, teardown, unwrap, type World } from "../inventory/actionSetup";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/session", () => {
  class UnauthorizedError extends Error {}
  const requireSession = async () => {
    if (!auth.userId) throw new UnauthorizedError();
    return { user: { id: auth.userId } };
  };
  return { UnauthorizedError, requireSession, requireFreshSession: requireSession };
});

// Already 1 March in the household.
const at = Date.parse("2024-02-29T22:01:00Z");
let world: World;
beforeEach(() => {
  world = makeWorld();
  auth.userId = world.user.id;
  vi.spyOn(systemClock, "now").mockReturnValue(at);
});
afterEach(() => {
  vi.restoreAllMocks();
  teardown(world);
});

function add(fields: Partial<typeof asset.$inferInsert> = {}) {
  const id = newId();
  writeTx(world.handle.db, tx => tx.insert(asset).values({
    id, name: "Sensor", status: "installed", category: "appliance", createdAtMs: at, updatedAtMs: at, ...fields,
  }).run());
  return id;
}

function read(id: string) {
  return world.handle.db.select().from(asset).where(eq(asset.id, id)).get()!;
}

function review() {
  const rows = listEquipment(world.handle.db, {
    nowMs: at, includeHistoric: true, batteryThresholdPct: 20, batteryStaleHours: 24,
  }).groups.flatMap(group => group.rows);
  return {
    expectedAccountId: world.user.id, requestId: newId(),
    installedOn: "2024-02-01", installedOnPrecision: "month",
    selection: rows.flatMap(row => row.missingInstallation ? [{
      assetId: row.id, updatedAtMs: row.updatedAtMs, houseSymbol: row.houseSymbol,
      precision: row.missingInstallation.precision,
    }] : []),
  };
}

it("fills both missing date states, preserving schedules, work, notes and prior dates", async () => {
  const { db } = world.handle;
  const first = add({ installedOnPrecision: "unknown", notes: "Keep" });
  const second = add();
  const prior = add({ installedOn: "2019-06-02" });
  const planId = newId();
  writeTx(db, tx => {
    tx.insert(maintenancePlan).values({
      id: planId, title: "Check sensor", assetId: first, scheduleKind: "interval_from_completion",
      recurrenceJson: '{"v":1,"kind":"interval_from_completion","every":6,"unit":"month"}',
      scheduleAnchorSource: "user_chosen", scheduleAnchorDate: "2023-12-01",
      assignmentMode: "shared", status: "active", createdAtMs: at, updatedAtMs: at,
    }).run();
    tx.insert(maintenanceOccurrence).values({
      id: newId(), source: "plan", planId, assetId: first, title: "Check sensor", assignmentMode: "shared",
      dueDate: "2024-06-01", originalDueDate: "2024-06-01", createdAtMs: at, updatedAtMs: at,
    }).run();
  });
  const plan = db.select().from(maintenancePlan).all();
  const work = db.select().from(maintenanceOccurrence).all();
  const input = review();
  expect(unwrap(await fillInstallationDates(input))).toEqual({ changedCount: 2 });
  for (const id of [first, second]) {
    const row = read(id);
    expect(row).toMatchObject({
      installedOn: "2024-02-01", installedOnPrecision: "month", updatedBy: world.user.id, updatedAtMs: at + 1,
    });
    expect(installationDateLabel(row)).toBe("February 2024");
    expect(exactInstallationDay(row)).toBeNull();
  }
  expect(read(first).notes).toBe("Keep");
  expect(exactInstallationDay(read(prior))).toBe("2019-06-02");
  expect(review().selection).toEqual([]);
  const audit = db.select().from(auditLog).where(eq(auditLog.requestId, input.requestId)).all();
  expect(audit).toHaveLength(2);
  expect(JSON.parse(audit.find(row => row.entityId === first)!.changesJson!)).toEqual({
    installedOn: [null, "2024-02-01"], installedOnPrecision: ["unknown", "month"],
  });
  expect(db.select().from(maintenancePlan).all()).toEqual(plan);
  expect(db.select().from(maintenanceOccurrence).all()).toEqual(work);
  expect(db.select().from(completion).all()).toHaveLength(0);
});

it("protects legacy pairs, virtual units, planned units and history even with a forged selection", async () => {
  const good = add();
  const excluded = [
    add({ installedOn: "2020-03-05" }),
    add({ installedOn: "2020-01-01", installedOnPrecision: "unknown" }),
    add({ installedOnPrecision: "month" }),
    add({ status: "planned" }), add({ status: "removed", removedOn: "2023-03-01" }),
    add({ category: "software" }), add({ isVirtual: true }), add({ replacedByAssetId: good }),
  ];
  const input = review();
  expect(input.selection.map(row => row.assetId)).toEqual([good]);
  for (const assetId of excluded) {
    const forged = { assetId, updatedAtMs: at, precision: null, houseSymbol: null };
    expect(expectRefusal(await fillInstallationDates({ ...input, selection: [...input.selection, forged] }))).toBe("equipment_changed");
  }
  expect(read(good).installedOn).toBeNull();
});

it("requires valid calendar days and canonical month and year values through household today", async () => {
  const id = add();
  const input = review();
  for (const [installedOn, installedOnPrecision] of [
    ["2023-02-29", "exact"], ["0000-01-01", "year"], ["2024-03-01", "year"], ["2024-02-02", "month"],
  ]) {
    expect(expectRefusal(await fillInstallationDates({ ...input, installedOn, installedOnPrecision }))).toBe("installation_date_invalid");
  }
  for (const [installedOn, installedOnPrecision] of [
    ["2024-03-02", "exact"], ["2024-04-01", "month"], ["2025-01-01", "year"],
  ]) {
    expect(expectRefusal(await fillInstallationDates({ ...input, installedOn, installedOnPrecision }))).toBe("installation_date_future");
  }
  unwrap(await fillInstallationDates({ ...input, installedOn: "2024-03-01", installedOnPrecision: "exact" }));
  expect(exactInstallationDay(read(id))).toBe("2024-03-01");
});

it("rejects account changes, duplicate and oversized selections and changed versions or precision", async () => {
  const id = add();
  add();
  const input = review();
  auth.userId = "";
  expect(expectRefusal(await fillInstallationDates(input))).toBe("unauthorized");
  auth.userId = newId();
  expect(expectRefusal(await fillInstallationDates(input))).toBe("equipment_account_changed");
  auth.userId = world.user.id;
  const item = input.selection[0]!;
  for (const selection of [[], [item, item], Array.from({ length: 201 }, () => ({ ...item, assetId: newId() }))]) {
    expect(expectRefusal(await fillInstallationDates({ ...input, selection }))).toBe("invalid_request");
  }
  const { db } = world.handle;
  writeTx(db, tx => tx.update(asset).set({ installedOnPrecision: "unknown" }).where(eq(asset.id, id)).run());
  expect(expectRefusal(await fillInstallationDates(input))).toBe("equipment_changed");
  const next = review();
  writeTx(db, tx => tx.update(asset).set({ updatedAtMs: at + 1 }).where(eq(asset.id, id)).run());
  expect(expectRefusal(await fillInstallationDates(next))).toBe("equipment_changed");
  expect(review().selection).toHaveLength(2);
  expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
});

it("aborts the entire batch if a House marker changed after review", async () => {
  const { db } = world.handle;
  const assetId = add();
  add();
  const input = review();
  writeTx(db, tx => {
    tx.insert(modelRevision).values({
      id: "rev", modelId: "fixture", contentHash: "fixture", status: "current", schemaVersion: "1.0",
      generatedAtMs: 1, importedAtMs: 1, coordinateSystemJson: "{}", nodeCount: 1,
    }).run();
    tx.update(householdSetting).set({ currentModelRevisionId: "rev", currentModelId: "fixture" }).run();
    tx.insert(modelNode).values({ id: "room-node", revisionId: "rev", nodeId: "room", kind: "room", name: "Workshop" }).run();
    tx.insert(assetPlacement).values({
      id: "marker", assetId, modelRevisionId: "rev", modelNodeId: "room", placementKind: "body",
      posX: 1, posY: 1, posZ: 1, symbol: "sensor", createdAtMs: 1, updatedAtMs: 1,
    }).run();
  });
  expect(expectRefusal(await fillInstallationDates(input))).toBe("equipment_changed");
  expect(unwrap(await fillInstallationDates(review()))).toEqual({ changedCount: 2 });
});

it("confirms only an exact retry after a later correction and keeps the original year approximate", async () => {
  const { db } = world.handle;
  const id = add();
  const input = { ...review(), installedOn: "2022-01-01", installedOnPrecision: "year" };
  expect(unwrap(await fillInstallationDates(input))).toEqual({ changedCount: 1 });
  expect(exactInstallationDay(read(id))).toBeNull();
  expect(installationDateLabel(read(id))).toBe("2022");
  writeTx(db, tx => tx.update(asset).set({ installedOn: "2022-04-09", installedOnPrecision: "exact" }).run());
  expect(unwrap(await fillInstallationDates(input))).toEqual({ changedCount: 1 });
  expect(expectRefusal(await fillInstallationDates({ ...input, installedOnPrecision: "exact" }))).toBe("equipment_changed");
  expect(exactInstallationDay(read(id))).toBe("2022-04-09");
  expect(db.select().from(auditLog).where(eq(auditLog.requestId, input.requestId)).all()).toHaveLength(1);
});
