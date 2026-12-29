/**
 * Integration: the completion action family, and photo linking.
 *
 * The two contracts asserted here are the ones the whole slice is built around:
 *
 *  - **§5.3** — the server never guesses about stock. A short line comes back as
 *    `insufficient_stock` with its lines, nothing is written, and resubmitting with a per-line
 *    choice **and the same `requestId`** commits exactly once.
 *  - **§5.4** — a void deletes nothing: the completion row stays, the stock is reversed by mirror
 *    rows, and the task reopens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  revalidatePath: () => undefined,
  revalidateTag: () => undefined,
}));
vi.mock("@/server/auth/session", () => ({
  requireFreshSession: async () => {
    const { currentUser } = await import("./harness");
    return { user: { id: currentUser() } };
  },
  requireSession: async () => {
    const { currentUser } = await import("./harness");
    return { user: { id: currentUser() } };
  },
  UnauthorizedError: class UnauthorizedError extends Error {},
}));

import { eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { asset, assetReplacement } from "@/db/schema/assets";
import { attachment, attachmentLink } from "@/db/schema/attachments";
import { procedureChecklistItem, procedureStep } from "@/db/schema/procedures";
import { upsertProgress } from "@/server/operations/maintenance/progress";
import { part, stockTransaction } from "@/db/schema/inventory";
import {
  completion,
  completionMaterial,
  maintenanceOccurrence,
  maintenancePlan,
  occurrenceProgressItem,
  serviceBooking,
  serviceProvider,
} from "@/db/schema/maintenance";
import { availableMilli } from "@/domain/inventory";
import { prefillMaterials } from "@/features/maintenance/materials";
import { headsetTaskWrite } from "@/house/xr/headsetTasksTypes";
import { listCompletionSupplies } from "@/server/actions/maintenance/supplies";
import { loadMaterialLines, loadTaskDetail } from "@/server/queries/maintenance/task";
import { linkTaskPhoto, unlinkTaskPhoto } from "@/server/actions/maintenance/attachments";
import { bookProfessional, createProvider, updateBooking } from "@/server/actions/maintenance/bookings";
import {
  completeTask,
  correctTaskCompletion,
  voidTaskCompletion,
} from "@/server/actions/maintenance/complete";
import {
  addStock,
  addConsumable,
  makeAsset,
  makeOccurrence,
  makePart,
  makePlan,
  makeProcedure,
  makeWorld,
  type TestWorld,
} from "../../domain/fixtures";
import {
  clearTestDb,
  expectFail,
  expectOk,
  freezeClock,
  signIn,
  useTestDb,
  type FrozenClock,
} from "./harness";

const START = "2026-09-08T09:00:00+03:00";

let world: TestWorld;
let clock: FrozenClock;

beforeEach(() => {
  world = makeWorld(START);
  clock = freezeClock(world.clock.now());
  useTestDb(world.handle);
  signIn(world.lucas.id);
});

afterEach(() => {
  clock.restore();
  clearTestDb();
  world.close();
});

interface Fixture {
  planId: string;
  occurrenceId: string;
  partId: string;
}

/** A six-monthly filter plan with one open task and a two-filter requirement. */
function filterPlan(stockMilli: number): Fixture {
  const partId = makePart(world, { name: "HEPA filter F7" });
  if (stockMilli > 0) addStock(world, partId, stockMilli);
  const planId = makePlan(world, {
    rule: { v: 1, kind: "interval_from_completion", every: 6, unit: "month" },
    anchorDate: "2026-03-08",
    materials: [{ partId, qtyMilli: 2000 }],
  });
  const occurrenceId = makeOccurrence(world, { planId, dueDate: "2026-09-08", status: "due" });
  return { planId, occurrenceId, partId };
}

describe("supplies used on an open task", () => {
  it.each([0, 30])("records and corrects 50 plan and 40 procedure supplies with %i equipment extras", async (extraCount) => {
    const assetId = makeAsset(world);
    const planned = Array.from({ length: 90 }, (_, i) => ({
      partId: makePart(world, { name: `Supply ${i}` }), qtyMilli: 1000, isRequired: i === 89,
    }));
    const used = planned[89]!.partId;
    addStock(world, used, 2000);
    const { procedureId, versionId } = makeProcedure(world, { materials: planned.slice(50) });
    const planId = makePlan(world, {
      assetId, procedureId, rule: { v: 1, kind: "one_off" }, anchorDate: "2026-09-08", materials: planned.slice(0, 50),
    });
    const occurrenceId = makeOccurrence(world, { assetId, planId, procedureVersionId: versionId, dueDate: "2026-09-08" });
    const db = world.handle.db;
    const expected = prefillMaterials(loadMaterialLines(db, occurrenceId, "2026-09-08"));
    expect(expected).toHaveLength(90);
    const extras = Array.from({ length: extraCount }, (_, i) => {
      const partId = makePart(world, { name: `Spare ${i}` });
      addConsumable(world, assetId, partId, 1000);
      addStock(world, partId, 1000);
      return { partId, actualQtyMilli: 1000 };
    });
    const materials = [...expected, ...extras];
    const requestId = newId();
    expect(headsetTaskWrite.safeParse({
      kind: "complete", occurrenceId, requestId, confirmed: true, outcome: "done", materials,
    }).success).toBe(true);

    const request = { occurrenceId, requestId, completedAt: { mode: "now" }, materials };
    const recorded = expectOk(await completeTask(request));
    expect(recorded.lines).toHaveLength(90 + extraCount);
    expect(expectOk(await completeTask(request)).idempotentReplay).toBe(true);
    expect(db.select().from(completionMaterial).all()).toHaveLength(90 + extraCount);
    expect(availableMilli(db, used)).toBe(1000);
    const corrected = materials.map(line => line.partId === used ? { ...line, actualQtyMilli: 0 } : line);
    expect(expectOk(await correctTaskCompletion({
      occurrenceId, completionId: recorded.completionId, materials: corrected,
    })).corrections).toBe(1);
    expect(availableMilli(db, used)).toBe(2000);
  });

  it("rejects 121 supply rows before recording or correcting work", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08" });
    const materials = Array.from({ length: 121 }, () => ({ partId: newId(), actualQtyMilli: 0 }));
    const requestId = newId();
    expect(headsetTaskWrite.safeParse({
      kind: "complete", occurrenceId, requestId, confirmed: true, outcome: "done", materials,
    }).success).toBe(false);
    const request = { occurrenceId, requestId, completedAt: { mode: "now" }, materials };
    expect(expectFail(await completeTask(request)).error).toBe("invalid_request");
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);
    const { completionId } = expectOk(await completeTask({ ...request, materials: [] }));
    expect(expectFail(await correctTaskCompletion({ occurrenceId, completionId, materials })).error).toBe("invalid_request");
  });

  it("offers saved equipment amounts first, excludes planned or unavailable parts, and searches the rest", async () => {
    const assetId = makeAsset(world);
    const gasket = makePart(world, { name: "Z gasket" });
    const oil = makePart(world, { name: "Pömp oil", unit: "ml", trackingMode: "measured" });
    const archived = makePart(world, { name: "Old" });
    const expected = makePart(world, { name: "Planned" });
    makePart(world, { name: "Definition", isKit: true, stockMode: "not_stocked" });
    addConsumable(world, assetId, gasket, 2000, "seal");
    addConsumable(world, assetId, expected, 1000);
    addStock(world, gasket, 3000);
    addStock(world, expected, 2000);
    const planId = makePlan(world, { assetId, rule: { v: 1, kind: "one_off" }, anchorDate: "2026-09-08",
      materials: [{ partId: expected, qtyMilli: 1000 }] });
    const occurrenceId = makeOccurrence(world, { assetId, planId, dueDate: "2026-09-08" });
    const input = { occurrenceId, expectedAccountId: world.lucas.id, query: "" };
    const db = world.handle.db;
    writeTx(db, tx => {
      tx.update(part).set({ archivedAtMs: world.clock.now() }).where(eq(part.id, archived)).run();
      tx.update(stockTransaction).set({ occurredLocalDate: "2026-09-09" }).where(eq(stockTransaction.partId, expected)).run();
    });
    expect(loadMaterialLines(db, occurrenceId, "2026-09-08")).toMatchObject([{ partId: expected, availableMilli: 0 }]);
    expect(loadMaterialLines(db, occurrenceId, "2026-09-09")).toMatchObject([{ partId: expected, availableMilli: 2000 }]);
    expect(expectOk(await listCompletionSupplies(input))).toMatchObject({ more: false, choices: [
      { partId: gasket, suggestedQtyMilli: 2000, availableMilli: 3000 },
      { partId: oil, suggestedQtyMilli: null, trackingMode: "measured", unit: "ml" },
    ] });
    expect(expectOk(await listCompletionSupplies({ ...input, query: "oil POMP" })).choices).toMatchObject([{ partId: oil }]);
    addConsumable(world, assetId, gasket, 1000, "other");
    expect(expectOk(await listCompletionSupplies(input)).choices[0]?.suggestedQtyMilli).toBeNull();
    signIn(world.marja.id);
    expect(expectFail(await listCompletionSupplies(input)).error).toBe("completion_account_changed");
  });

  it("pages available extras after excluding the open draft, even with repeated names", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08" });
    const lookup = { occurrenceId, expectedAccountId: world.lucas.id, query: "clip" };
    const ids = Array.from({ length: 42 }, () => makePart(world, { name: "Cover clip" })).sort();
    const first = expectOk(await listCompletionSupplies(lookup));
    expect(first.more).toBe(true);
    expect(first.choices.map(row => row.partId)).toEqual(ids.slice(0, 20));
    const added = ids.slice(0, 20);
    const next = expectOk(await listCompletionSupplies({ ...lookup, added }));
    expect(next.choices.map(row => row.partId)).toEqual(ids.slice(20, 40));
    const last = expectOk(await listCompletionSupplies({ ...lookup, added, page: 1 }));
    expect(last.more).toBe(false);
    expect(last.choices.map(row => row.partId)).toEqual(ids.slice(40));
  });

  it("records an unplanned spare once, rejects changed units, and restores stock on void", async () => {
    const spare = makePart(world, { name: "Seal" });
    addStock(world, spare, 2000);
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08" });
    const lookup = { occurrenceId, expectedAccountId: world.lucas.id, query: "" };
    expect(expectOk(await listCompletionSupplies(lookup)).choices).toMatchObject([{ partId: spare }]);
    const line = { partId: spare, expectedQtyMilli: null, actualQtyMilli: 1000, expectedUnit: "pcs", expectedTrackingMode: "discrete" };
    const input = { occurrenceId, expectedAccountId: world.lucas.id, requestId: "spare-once", completedAt: { mode: "now" }, materials: [line] };
    expect(expectFail(await completeTask({ ...input, materials: [{ ...line, expectedUnit: "ml" }] })).error).toBe("completion_supply_changed");
    const { completionId } = expectOk(await completeTask(input));
    expect(expectOk(await completeTask(input)).idempotentReplay).toBe(true);
    expect(availableMilli(world.handle.db, spare)).toBe(1000);
    expect(world.handle.db.select().from(completionMaterial).all()).toMatchObject([
      { partId: spare, actualQtyMilli: 1000, expectedQtyMilli: null },
    ]);
    expect(expectFail(await listCompletionSupplies(lookup)).error).toBe("occurrence_not_open");
    expectOk(await voidTaskCompletion({ occurrenceId, completionId, reason: "Wrong unit", requestId: "spare-void" }));
    expect(availableMilli(world.handle.db, spare)).toBe(2000);
  });
});

async function visitFixture() {
  const { occurrenceId, partId } = filterPlan(5000);
  const { providerId } = expectOk(await createProvider({ name: "Fixture filter service" }));
  const { bookingId } = expectOk(await bookProfessional({
    occurrenceId, providerId, status: "confirmed", scheduledDate: "2026-09-08",
  }));
  const input = {
    occurrenceId, requestId: "record-booked-work", expectedAccountId: world.lucas.id,
    completedAt: { mode: "now" as const }, performedByProviderId: providerId,
    bookedVisit: { id: bookingId, status: "confirmed" as const, updatedAtMs: clock.now(), providerId },
    notes: "Checked the seals", materials: [{ partId, actualQtyMilli: 2000 }],
  };
  return { input, occurrenceId, bookingId, providerId, partId };
}

describe("completeTask", () => {
  const product = { manufacturer: "Example", modelName: "Fan-1", productCode: "FAN-1A" };
  const unknown = { manufacturer: null, modelName: null, productCode: null, expectedLifeYears: null };
  it("checks the reviewed unit before recording a swap and replays once after its revision changes", async () => {
    const { db } = world.handle;
    const assetId = makeAsset(world);
    const otherId = makeAsset(world);
    const partId = makePart(world);
    addStock(world, partId, 3000);
    writeTx(db, tx => tx.update(asset).set(product).where(eq(asset.id, assetId)).run());
    const planId = makePlan(world, { assetId, rule: { v: 1, kind: "interval_from_completion", every: 6, unit: "month" },
      anchorDate: "2026-03-08", materials: [{ partId, qtyMilli: 1000 }] });
    const occurrenceId = makeOccurrence(world, { planId, assetId, dueDate: "2026-09-08", status: "due" });
    const saved = () => loadTaskDetail(db, occurrenceId)?.target?.savedProduct;
    const review = saved()!.review;
    expect(saved()).toEqual({ ...product, review: { assetId, updatedAtMs: world.clock.now() } });
    const input = {
      occurrenceId, requestId: newId(), completedAt: { mode: "now" }, expectedAccountId: world.lucas.id,
      materials: [{ partId, actualQtyMilli: 1000 }],
      replacement: { reason: "failure", review, newAsset: { productDetails: "as_entered", ...product } },
    };
    expect(expectFail(await completeTask({ ...input, expectedAccountId: undefined })).error).toBe("completion_account_changed");
    const other = { ...input.replacement, review: { ...review, assetId: otherId } };
    expect(expectFail(await completeTask({ ...input, replacement: other })).error).toBe("completion_replacement_changed");
    const corrected = { modelName: "Fan-2", updatedAtMs: review.updatedAtMs + 1 };
    writeTx(db, tx => tx.update(asset).set(corrected).where(eq(asset.id, assetId)).run());
    expect(expectFail(await completeTask(input)).error).toBe("completion_replacement_changed");
    expect(db.select().from(completion).all()).toHaveLength(0);
    expect(db.select().from(assetReplacement).all()).toHaveLength(0);
    expect(db.select().from(maintenanceOccurrence).get()?.status).toBe("due");
    expect(db.select().from(maintenancePlan).get()?.assetId).toBe(assetId);
    expect(availableMilli(db, partId)).toBe(3000);

    const retry = { ...input, replacement: { ...input.replacement, review: saved()!.review,
      newAsset: { ...input.replacement.newAsset, modelName: corrected.modelName } } };
    const first = expectOk(await completeTask(retry));
    expect(expectOk(await completeTask(retry))).toMatchObject({ completionId: first.completionId, idempotentReplay: true });
    expect(db.select().from(assetReplacement).all()).toHaveLength(1);
    expect(db.select().from(maintenancePlan).get()?.assetId).toBe(first.replacement!.newAssetId);
    expect(availableMilli(db, partId)).toBe(2000);
  });

  it.each([
    { scenario: "blank", newAsset: { productDetails: "as_entered", manufacturer: null, modelName: "  ", serialNumber: "" },
      expected: unknown },
    { scenario: "partial", newAsset: { productDetails: "as_entered", manufacturer: "New maker", productCode: " " },
      expected: { ...unknown, manufacturer: "New maker" } },
    { scenario: "reused", newAsset: { productDetails: "as_entered", ...product }, expected: { ...unknown, ...product } },
    { scenario: "legacy", newAsset: { modelName: null }, expected: { ...product, expectedLifeYears: 10 } },
  ])("records $scenario product details when replacing a unit during work", async ({ newAsset, expected }) => {
    const { db } = world.handle;
    const assetId = makeAsset(world);
    writeTx(db, tx => tx.update(asset).set({ ...product, serialNumber: "ORIGINAL", expectedLifeYears: 10 })
      .where(eq(asset.id, assetId)).run());
    const occurrenceId = makeOccurrence(world, { assetId, dueDate: "2026-09-08", status: "due" });
    const input = {
      occurrenceId, requestId: newId(), completedAt: { mode: "now" }, expectedAccountId: world.lucas.id,
      replacement: { reason: "failure", newAsset },
    };
    const result = expectOk(await completeTask(input));
    expect(result.replacement?.oldAssetId).toBe(assetId);
    expect(db.select().from(asset).where(eq(asset.id, result.replacement!.newAssetId)).get()).toMatchObject({
      ...expected, serialNumber: null, replacesAssetId: assetId,
    });
    expect(expectOk(await completeTask(input))).toMatchObject({ completionId: result.completionId, idempotentReplay: true });
    expect(db.select().from(assetReplacement).all()).toHaveLength(1);
    expect(db.select().from(completion).get()?.assetId).toBe(assetId);
  });

  it("only credits a booked provider on confirmation and replays even after archival", async () => {
    const { input, providerId, partId } = await visitFixture();
    const db = world.handle.db;
    expect(expectFail(await completeTask({ ...input, expectedAccountId: undefined })).error).toBe("completion_account_changed");
    signIn(world.marja.id);
    expect(expectFail(await completeTask(input)).error).toBe("completion_account_changed");
    signIn(world.lucas.id);
    expect(expectFail(await completeTask({ ...input, performedByUserId: world.lucas.id })).error).toBe("completion_visit_changed");
    expect(expectFail(await completeTask({ ...input, performedByProviderId: null })).error).toBe("completion_visit_changed");
    expect(db.select().from(completion).all()).toHaveLength(0);
    expect(availableMilli(db, partId)).toBe(5000);

    const first = expectOk(await completeTask(input));
    writeTx(db, tx => tx.update(serviceProvider).set({ archivedAtMs: clock.now() }).where(eq(serviceProvider.id, providerId)).run());
    expect(expectOk(await completeTask(input))).toMatchObject({ completionId: first.completionId, idempotentReplay: true });
    expect(db.select().from(completion).all()).toMatchObject([{
      performedByProviderId: providerId, performedByUserId: null, recordedBy: world.lucas.id, notes: input.notes,
    }]);
    expect(db.select().from(serviceBooking).get()?.status).toBe("confirmed");
    expect(availableMilli(db, partId)).toBe(3000);
  });

  it("requires a fresh choice on a changed visit, allowing the actual technician instead", async () => {
    const { input, bookingId, occurrenceId, partId } = await visitFixture();
    const db = world.handle.db;
    const { providerId } = expectOk(await createProvider({ name: "Fixture technician" }));
    const other = makeOccurrence(world, { dueDate: "2026-09-08" });
    expect(expectFail(await completeTask({ ...input, occurrenceId: other })).error).toBe("completion_visit_changed");
    expect(expectFail(await completeTask({ ...input, performedByProviderId: providerId })).error).toBe("completion_visit_changed");
    expectOk(await updateBooking({ bookingId, occurrenceId, status: "confirmed", reference: "Changed" }));
    expect(expectFail(await completeTask(input)).error).toBe("completion_visit_changed");
    expectOk(await updateBooking({ bookingId, occurrenceId, status: "attended", providerId }));
    expect(expectFail(await completeTask(input)).error).toBe("completion_visit_changed");
    expect(db.select().from(completion).all()).toHaveLength(0);
    expect(availableMilli(db, partId)).toBe(5000);
    expectOk(await completeTask({ ...input, bookedVisit: undefined, performedByProviderId: input.performedByProviderId }));
    expect(db.select().from(completion).get()).toMatchObject({ performedByProviderId: input.performedByProviderId, notes: input.notes });
  });

  it("refuses archived providers even when a stale form still offers the shortcut or manual choice", async () => {
    const { input, providerId, partId } = await visitFixture();
    const db = world.handle.db;
    writeTx(db, tx => tx.update(serviceProvider).set({ archivedAtMs: clock.now() }).where(eq(serviceProvider.id, providerId)).run());
    expect(expectFail(await completeTask(input)).error).toBe("provider_archived");
    expect(expectFail(await completeTask({ ...input, bookedVisit: undefined })).error).toBe("provider_archived");
    expect(db.select().from(completion).all()).toHaveLength(0);
    expect(availableMilli(db, partId)).toBe(5000);
  });

  it("does not suggest or accept an unconfirmed, missed or cancelled visit", async () => {
    const { input, bookingId, occurrenceId, partId } = await visitFixture();
    const db = world.handle.db;
    for (const status of ["requested", "no_show", "cancelled"] as const) {
      expectOk(await updateBooking({ bookingId, occurrenceId, status }));
      const current = db.select().from(serviceBooking).where(eq(serviceBooking.id, bookingId)).get()!;
      const bookedVisit = { ...input.bookedVisit, status, updatedAtMs: current.updatedAtMs };
      expect(expectFail(await completeTask({ ...input, bookedVisit })).error).toBe("completion_visit_changed");
    }
    expect(db.select().from(completion).all()).toHaveLength(0);
    expect(availableMilli(db, partId)).toBe(5000);
  });

  it("records the completion, deducts stock and generates the successor", async () => {
    const { planId, occurrenceId, partId } = filterPlan(5000);

    const data = expectOk(
      await completeTask({
        occurrenceId,
        requestId: "req-complete-0001",
        completedAt: { mode: "now" },
        performedByUserId: world.lucas.id,
        notes: "Outer filter was much dirtier than the inner one.",
        effortMinutes: 25,
        materials: [{ partId, actualQtyMilli: 2000, expectedQtyMilli: 2000 }],
      }),
    );

    expect(data.idempotentReplay).toBe(false);
    expect(data.stockResolution).toBe("sufficient");
    // Completion-anchored: six months after the completion date, which is today.
    expect(data.nextDueDate).toBe("2027-03-08");

    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.status).toBe("completed");
    expect(occ?.completionId).toBe(data.completionId);

    const plan = world.handle.db
      .select()
      .from(maintenancePlan)
      .where(eq(maintenancePlan.id, planId))
      .get();
    expect(plan?.lastCompletionId).toBe(data.completionId);
    expect(plan?.scheduleAnchorSource).toBe("completion");
    expect(plan?.scheduleAnchorDate).toBe("2026-09-08");

    expect(availableMilli(world.handle.db, partId)).toBe(3000);

    const lines = world.handle.db
      .select()
      .from(completionMaterial)
      .where(eq(completionMaterial.completionId, data.completionId))
      .all();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ actualQtyMilli: 2000, shortfallMilli: 0, resolution: "sufficient" });
  });

  it("records a backdated completion in the household time zone, not the browser's", async () => {
    const { occurrenceId, partId } = filterPlan(5000);
    const data = expectOk(
      await completeTask({
        occurrenceId,
        requestId: "req-complete-0002",
        completedAt: { mode: "date", date: "2026-09-05", time: "18:30" },
        completedAtPrecision: "exact",
        performedByUserId: world.lucas.id,
        materials: [{ partId, actualQtyMilli: 2000 }],
      }),
    );
    const row = world.handle.db
      .select()
      .from(completion)
      .where(eq(completion.id, data.completionId))
      .get();
    expect(row?.completedLocalDate).toBe("2026-09-05");
    // The anchor follows the real completion date, so the next one is six months from the 5th.
    expect(data.nextDueDate).toBe("2027-03-05");
  });

  it("keeps a shared-browser draft and its retry with the account that started it", async () => {
    const { occurrenceId, partId } = filterPlan(5000);
    const input = {
      occurrenceId,
      requestId: "req-complete-0003",
      expectedAccountId: world.lucas.id,
      completedAt: { mode: "now" as const },
      performedByUserId: world.marja.id,
      materials: [{ partId, actualQtyMilli: 2000 }],
    };
    signIn(world.marja.id);
    expect(expectFail(await completeTask(input)).error).toBe("completion_account_changed");
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);
    expect(availableMilli(world.handle.db, partId)).toBe(5000);
    signIn(world.lucas.id);
    const first = expectOk(await completeTask(input));
    signIn(world.marja.id);
    expect(expectFail(await completeTask(input)).error).toBe("completion_account_changed");
    signIn(world.lucas.id);
    const second = expectOk(await completeTask(input));

    expect(second.completionId).toBe(first.completionId);
    expect(second.idempotentReplay).toBe(true);
    // One completion, one deduction.
    expect(world.handle.db.select().from(completion).all()).toHaveLength(1);
    expect(availableMilli(world.handle.db, partId)).toBe(3000);
  });

  it("binds a replay to its original task and recorder", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08" });
    const other = makeOccurrence(world, { dueDate: "2026-09-08" });
    const input = { occurrenceId, requestId: "bound-recording", completedAt: { mode: "now" as const } };
    expectOk(await completeTask(input));
    expect(expectFail(await completeTask({ ...input, occurrenceId: other })).error).toBe("completion_request_mismatch");
    signIn(world.marja.id);
    expect(expectFail(await completeTask(input)).error).toBe("completion_request_mismatch");
    expect(world.handle.db.select().from(completion).all()).toHaveLength(1);
  });

  it("rolls back sibling readings on a conflict, verifies frozen item ownership and replays a clear once", async () => {
    const { versionId } = makeProcedure(world, { requiresValue: "number" });
    const db = world.handle.db;
    const gauge = db.select().from(procedureChecklistItem).where(eq(procedureChecklistItem.versionId, versionId)).get()!;
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", procedureVersionId: versionId });
    const stepId = newId();
    const textId = newId();
    writeTx(db, tx => {
      tx.insert(procedureStep).values({ id: stepId, versionId, seq: 0, title: "Check seal" }).run();
      tx.insert(procedureChecklistItem).values({ id: textId, versionId, stepId, seq: 0, text: "Seal note", requiresValue: "text" }).run();
      upsertProgress(tx, occurrenceId, world.marja.id, world.clock.now(), {
        itemKind: "checklist", stepId: null, checklistItemId: gauge.id, state: "done", valueNumber: 23,
      });
    });
    const note = { checklistItemId: textId, stepId, kind: "text" as const, expected: null, value: "Intact" };
    const number = { checklistItemId: gauge.id, stepId: null, kind: "number" as const, expected: null, value: null };
    const input = { occurrenceId, requestId: "reading-rollback", completedAt: { mode: "now" as const } };
    const progress = () => db.select().from(occurrenceProgressItem).all();
    const failed = expectFail(await completeTask({ ...input, readings: [note, number] }));
    expect(failed).toMatchObject({ error: "checklist_reading_changed", details: { checklistItemId: gauge.id, latest: "23" } });
    for (const invalid of [{ ...note, stepId: null }, { ...number, checklistItemId: textId, stepId }]) {
      expect(expectFail(await completeTask({ ...input, readings: [invalid] })).error).toBe("unknown_checklist_item");
    }
    expect(progress()).toMatchObject([{ checklistItemId: gauge.id, valueNumber: 23, state: "done" }]);
    expect(db.select().from(completion).all()).toHaveLength(0);

    const agreed = { ...input, readings: [note, { ...number, expected: "23" }] };
    const first = expectOk(await completeTask(agreed));
    const saved = progress();
    expect(saved).toHaveLength(2);
    expect(saved).toEqual(expect.arrayContaining([
      expect.objectContaining({ checklistItemId: gauge.id, state: "done", valueNumber: null }),
      expect.objectContaining({ checklistItemId: textId, state: "todo", valueText: "Intact" }),
    ]));
    expect(expectOk(await completeTask(agreed))).toMatchObject({ completionId: first.completionId, idempotentReplay: true });
    expect(progress()).toEqual(saved);
  });

  describe("insufficient stock (§5.3)", () => {
    it("refuses without guessing, changes nothing, and lists the short lines", async () => {
      const { occurrenceId, partId } = filterPlan(1000);
      const failure = expectFail(
        await completeTask({
          occurrenceId,
          requestId: "req-short-0001",
          completedAt: { mode: "now" },
          performedByUserId: world.lucas.id,
          materials: [{ partId, actualQtyMilli: 2000, expectedQtyMilli: 2000 }],
        }),
      );

      expect(failure.error).toBe("insufficient_stock");
      const details = failure.details as {
        lines: { partId: string; partName: string; availableMilli: number; requestedMilli: number; options: string[] }[];
      };
      expect(details.lines).toHaveLength(1);
      expect(details.lines[0]).toMatchObject({
        partId,
        partName: "HEPA filter F7",
        availableMilli: 1000,
        requestedMilli: 2000,
      });
      expect(details.lines[0]?.options).toEqual([
        "adjust_up",
        "consume_available",
        "note_discrepancy",
      ]);

      // Nothing was written: no completion, no stock movement, task still open.
      expect(world.handle.db.select().from(completion).all()).toHaveLength(0);
      expect(availableMilli(world.handle.db, partId)).toBe(1000);
      const occ = world.handle.db
        .select()
        .from(maintenanceOccurrence)
        .where(eq(maintenanceOccurrence.id, occurrenceId))
        .get();
      expect(occ?.status).toBe("due");
    });

    it("commits once when the retry reuses the same requestId with a resolution", async () => {
      const { occurrenceId, partId } = filterPlan(1000);
      const requestId = "req-short-0002";
      const base = {
        occurrenceId,
        requestId,
        completedAt: { mode: "now" as const },
        performedByUserId: world.lucas.id,
      };

      expectFail(
        await completeTask({ ...base, materials: [{ partId, actualQtyMilli: 2000 }] }),
      );

      const data = expectOk(
        await completeTask({
          ...base,
          materials: [
            { partId, actualQtyMilli: 2000, resolutionIfShort: "adjust_up" },
          ],
        }),
      );

      expect(data.stockResolution).toBe("adjusted_up");
      expect(world.handle.db.select().from(completion).all()).toHaveLength(1);
      // "There was more on the shelf than recorded": the ledger is adjusted up by the missing
      // amount and then the full quantity is consumed, so the net effect is zero and there is no
      // outstanding shortfall to reconcile.
      expect(availableMilli(world.handle.db, partId)).toBe(0);
      const line = world.handle.db.select().from(completionMaterial).get();
      expect(line).toMatchObject({
        resolution: "adjusted_up",
        actualQtyMilli: 2000,
        shortfallMilli: 0,
      });
    });

    it("consume-what's-there records the smaller amount, not the requested one", async () => {
      const { occurrenceId, partId } = filterPlan(1000);
      expectOk(
        await completeTask({
          occurrenceId,
          requestId: "req-short-0003",
          completedAt: { mode: "now" },
          performedByUserId: world.lucas.id,
          materials: [
            { partId, actualQtyMilli: 2000, resolutionIfShort: "consume_available" },
          ],
        }),
      );
      const line = world.handle.db.select().from(completionMaterial).get();
      // What was *used* is still recorded as 2 filters — that is the fact. Only 1 could come out
      // of the ledger, so the difference stays visible as a shortfall instead of being smoothed
      // away, and the balance goes to zero rather than negative.
      expect(line).toMatchObject({
        actualQtyMilli: 2000,
        shortfallMilli: 1000,
        resolution: "consumed_available",
      });
      expect(availableMilli(world.handle.db, partId)).toBe(0);
    });

    it("note-the-discrepancy leaves the shortfall visible", async () => {
      const { occurrenceId, partId } = filterPlan(1000);
      expectOk(
        await completeTask({
          occurrenceId,
          requestId: "req-short-0004",
          completedAt: { mode: "now" },
          performedByUserId: world.lucas.id,
          materials: [
            { partId, actualQtyMilli: 2000, resolutionIfShort: "note_discrepancy" },
          ],
        }),
      );
      const line = world.handle.db.select().from(completionMaterial).get();
      // "Record the truth now, fix the books later": the whole quantity is consumed and the
      // balance is allowed to go negative, which is what makes the discrepancy impossible to miss.
      expect(line).toMatchObject({ resolution: "discrepancy_noted", actualQtyMilli: 2000 });
      expect(availableMilli(world.handle.db, partId)).toBe(-1000);
    });
  });

  it("refuses to complete a task that is already closed", async () => {
    const { occurrenceId, partId } = filterPlan(5000);
    expectOk(
      await completeTask({
        occurrenceId,
        requestId: "req-closed-0001",
        completedAt: { mode: "now" },
        performedByUserId: world.lucas.id,
        materials: [{ partId, actualQtyMilli: 2000 }],
      }),
    );
    // A different request id is a genuinely different attempt, so it must conflict rather than
    // replay (§5.2: exactly one completion).
    const failure = expectFail(
      await completeTask({
        occurrenceId,
        requestId: "req-closed-0002",
        completedAt: { mode: "now" },
        performedByUserId: world.lucas.id,
        materials: [{ partId, actualQtyMilli: 2000 }],
      }),
    );
    expect(failure.error).toBe("already_closed");
  });
});

describe("voidTaskCompletion", () => {
  it("keeps the row, reverses the stock, reopens the task and cancels the successor", async () => {
    const { planId, occurrenceId, partId } = filterPlan(5000);
    const completed = expectOk(
      await completeTask({
        occurrenceId,
        requestId: "req-void-0001",
        completedAt: { mode: "now" },
        performedByUserId: world.lucas.id,
        materials: [{ partId, actualQtyMilli: 2000 }],
      }),
    );
    expect(availableMilli(world.handle.db, partId)).toBe(3000);
    const successorId = completed.nextOccurrenceId;

    const data = expectOk(
      await voidTaskCompletion({
        completionId: completed.completionId,
        occurrenceId,
        reason: "logged against the wrong unit",
        requestId: "req-void-req-0001",
      }),
    );
    expect(data.reversals).toBe(1);

    // Nothing deleted.
    const row = world.handle.db
      .select()
      .from(completion)
      .where(eq(completion.id, completed.completionId))
      .get();
    expect(row).toBeDefined();
    expect(row?.voidedAtMs).not.toBeNull();
    expect(row?.voidReason).toBe("logged against the wrong unit");
    expect(
      world.handle.db
        .select()
        .from(completionMaterial)
        .where(eq(completionMaterial.completionId, completed.completionId))
        .all(),
    ).toHaveLength(1);

    // The balance is back, by a mirror row rather than by an update.
    expect(availableMilli(world.handle.db, partId)).toBe(5000);
    const reversal = world.handle.db
      .select()
      .from(stockTransaction)
      .all()
      .find((tx) => tx.reversesTransactionId !== null);
    expect(reversal).toBeDefined();

    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.status).toBe("due");
    expect(occ?.completionId).toBeNull();

    if (successorId !== null) {
      const successor = world.handle.db
        .select()
        .from(maintenanceOccurrence)
        .where(eq(maintenanceOccurrence.id, successorId))
        .get();
      expect(successor?.status).toBe("cancelled");
    }

    const plan = world.handle.db
      .select()
      .from(maintenancePlan)
      .where(eq(maintenancePlan.id, planId))
      .get();
    expect(plan?.lastCompletionId).toBeNull();
  });

  it("refuses a second void of the same completion", async () => {
    const { occurrenceId, partId } = filterPlan(5000);
    const completed = expectOk(
      await completeTask({
        occurrenceId,
        requestId: "req-void-0002",
        completedAt: { mode: "now" },
        performedByUserId: world.lucas.id,
        materials: [{ partId, actualQtyMilli: 2000 }],
      }),
    );
    expectOk(
      await voidTaskCompletion({
        completionId: completed.completionId,
        occurrenceId,
        reason: "wrong task",
        requestId: "void-request-a",
      }),
    );
    const failure = expectFail(
      await voidTaskCompletion({
        completionId: completed.completionId,
        occurrenceId,
        reason: "wrong task again",
        requestId: "void-request-b",
      }),
    );
    expect(failure.error).toBe("already_voided");
  });
});

describe("correctTaskCompletion", () => {
  it("writes a correction for the delta and never touches the original consumption row", async () => {
    const { occurrenceId, partId } = filterPlan(5000);
    const completed = expectOk(
      await completeTask({
        occurrenceId,
        requestId: "req-correct-0001",
        completedAt: { mode: "now" },
        performedByUserId: world.lucas.id,
        effortMinutes: 20,
        materials: [{ partId, actualQtyMilli: 2000 }],
      }),
    );

    const data = expectOk(
      await correctTaskCompletion({
        completionId: completed.completionId,
        occurrenceId,
        effortMinutes: 35,
        materials: [{ partId, actualQtyMilli: 1000 }],
      }),
    );
    expect(data.corrections).toBe(1);

    const row = world.handle.db
      .select()
      .from(completion)
      .where(eq(completion.id, completed.completionId))
      .get();
    expect(row?.effortMinutes).toBe(35);

    // One filter was put back: 5000 − 2000 + 1000.
    expect(availableMilli(world.handle.db, partId)).toBe(4000);
    const kinds = world.handle.db
      .select()
      .from(stockTransaction)
      .all()
      .map((tx) => tx.kind);
    expect(kinds).toContain("correction");
    expect(kinds.filter((kind) => kind === "consumption")).toHaveLength(1);
  });
});

describe("photo linking", () => {
  it("links an uploaded file to the task, dedupes the link, and unlinks without deleting it", async () => {
    const { occurrenceId } = filterPlan(5000);
    const attachmentId = newId();
    writeTx(world.handle.db, (tx) => {
      tx.insert(attachment)
        .values({
          id: attachmentId,
          kind: "photo",
          mime: "image/jpeg",
          byteSize: 2048,
          sha256: "a".repeat(64),
          storagePath: "2026/09/photo.jpg",
          originalFilename: "filter.jpg",
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        })
        .run();
    });

    const mismatch = expectFail(
      await linkTaskPhoto({
        attachmentId,
        scope: "occurrence",
        entityId: occurrenceId,
        occurrenceId,
        expectedAccountId: world.marja.id,
      }),
    );
    expect(mismatch.error).toBe("photo_account_changed");
    expect(world.handle.db.select().from(attachmentLink).all()).toHaveLength(0);

    const first = expectOk(
      await linkTaskPhoto({
        attachmentId,
        scope: "occurrence",
        entityId: occurrenceId,
        occurrenceId,
        role: "before",
      }),
    );
    // Linking the same file twice returns the existing link rather than a duplicate row.
    const second = expectOk(
      await linkTaskPhoto({
        attachmentId,
        scope: "occurrence",
        entityId: occurrenceId,
        occurrenceId,
        role: "after",
      }),
    );
    expect(second.linkId).toBe(first.linkId);
    expect(world.handle.db.select().from(attachmentLink).all()).toHaveLength(1);

    expectOk(await unlinkTaskPhoto({ linkId: first.linkId, occurrenceId }));
    expect(world.handle.db.select().from(attachmentLink).all()).toHaveLength(0);
    // The file itself is kept: detaching a photo is not deleting it.
    expect(world.handle.db.select().from(attachment).all()).toHaveLength(1);
  });

  it("refuses to link a file that does not exist", async () => {
    const { occurrenceId } = filterPlan(5000);
    const failure = expectFail(
      await linkTaskPhoto({
        attachmentId: newId(),
        scope: "occurrence",
        entityId: occurrenceId,
        occurrenceId,
      }),
    );
    expect(failure.error).toBe("not_found");
  });
});
