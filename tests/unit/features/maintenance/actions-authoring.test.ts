/**
 * Integration: the plan, procedure and booking action families.
 *
 * The rules being pinned down:
 *
 *  - **§2.4** — creating a plan writes a *schedule anchor*, never a completion. "Ask me later"
 *    pauses the plan and generates nothing rather than guessing a date.
 *  - **§1.6** — a published procedure version is frozen; editing forks a draft, and publishing
 *    supersedes without deleting.
 *  - **§3.2** — booking a professional does not complete the task and does not move the due date
 *    unless that is asked for explicitly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: () => undefined,
}));
vi.mock("@/server/auth/session", () => ({
  requireSession: async () => {
    const { currentUser } = await import("./harness");
    return { user: { id: currentUser() } };
  },
  requireFreshSession: async () => {
    const { currentUser } = await import("./harness");
    return { user: { id: currentUser() } };
  },
  UnauthorizedError: class UnauthorizedError extends Error {},
}));

import { revalidatePath } from "next/cache";
import { eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import { attachment, attachmentLink } from "@/db/schema/attachments";
import { documentText } from "@/db/schema/documentText";
import { auditLog } from "@/db/schema/household";
import { idempotencyKey } from "@/db/schema/system";
import { runHousekeeping } from "@/worker/jobs/housekeeping";
import { equipmentCare, manualScheduleOptions, matchingScheduleUnits, reviewedManualOptions } from "@/server/documents/equipmentCare";
import { EXTRACTOR_VERSION } from "@/server/documents/text";
import { readSourceSchedules } from "@/server/queries/maintenance/sourceSchedules";
import { readPlanFileCitation, readScheduleFileStart } from "@/server/queries/maintenance/planFile";
import { procedureReferenceEditorValue, procedureReferenceInput } from "@/features/maintenance/procedureReferenceInput";
import { asset, system, systemAsset } from "@/db/schema/assets";
import { haDevice } from "@/db/schema/ha";
import { location } from "@/db/schema/model";
import { registerRevision } from "@/server/house-model/revision";
import { FIXTURE_DIR, loadManifest } from "../../house/glb";
import { part, stockTransaction } from "@/db/schema/inventory";
import { completeOccurrence, voidCompletion } from "@/domain/completion";
import { readEquipmentSupplies } from "@/server/queries/maintenance/equipmentSupplies";
import { reorderSuggestions } from "@/domain/reorder";
import { listPlanTargets } from "@/server/queries/maintenance/targets";
import { readRepeatWork } from "@/server/queries/maintenance/repeatWork";
import { readAssetDetail } from "@/server/queries/assets/detail";
import { assetDeletionBlockers } from "@/server/queries/assets/trash";
import { replaceAsset } from "@/domain/assets";
import { listMaterialOptions, loadPlanDetail } from "@/server/queries/maintenance/plans";
import { loadPlanMaterials, loadProcedureMaterials, loadTaskDetail } from "@/server/queries/maintenance/task";
import { currentInstructionsUsingFile, loadProcedureDetail } from "@/server/queries/maintenance/procedures";
import {
  completion,
  maintenanceOccurrence,
  maintenancePlan,
  planFileCitation,
  planMaterial,
  serviceBooking,
} from "@/db/schema/maintenance";
import {
  procedure,
  procedureChecklistItem,
  procedureEquipmentNote,
  procedureReference,
  procedureStep,
  procedureVersion,
} from "@/db/schema/procedures";
import {
  cancelPlanAction,
  createPlan,
  startManualSchedules,
  previewSchedule,
  seedPlan,
  updatePlan,
} from "@/server/actions/maintenance/plans";
import {
  createProcedure,
  discardProcedureDraft,
  publishProcedureDraft,
  saveProcedure,
  saveProcedureDraft,
  startProcedureDraft,
} from "@/server/actions/maintenance/procedures";
import { bookProfessional, createProvider, updateBooking } from "@/server/actions/maintenance/bookings";
import { postponeTask } from "@/server/actions/maintenance/occurrence";
import { addConsumable, addStock, makeAsset, makeOccurrence, makePart, makePlan, makeWorld, type TestWorld } from "../../domain/fixtures";
import { linkDevice, seedLocations } from "../../ha-bridge/fixtures";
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

const SIX_MONTHS = {
  v: 1 as const,
  kind: "interval_from_completion" as const,
  every: 6,
  unit: "month" as const,
};

it("keeps the first setup accepted from two members and preserves deliberate re-anchoring", async () => {
  const db = world.handle.db;
  const assetId = makeAsset(world);
  const planId = makePlan(world, { assetId, rule: SIX_MONTHS, status: "paused" });
  const expectedStart = { target: `asset:${assetId}`, rule: SIX_MONTHS };
  const first = { planId, expectedStart, seed: { kind: "baseline_exact", date: "2026-02-08" }, idempotencyKey: "first-setup-member-one" };
  const saved = expectOk(await seedPlan(first));
  expect(saved.dueDate).toBe("2026-08-08");
  expect(vi.mocked(revalidatePath)).toHaveBeenCalledWith(`/equipment/${assetId}`);
  expect(expectOk(await seedPlan(first))).toEqual(saved);
  signIn(world.marja.id);
  const later = { planId, seed: { kind: "user_chosen", date: "2026-09-08" } };
  expect(expectFail(await seedPlan({ ...later, expectedStart, idempotencyKey: "stale-setup-member-two" })).error).toBe("plan_start_changed");
  const anchor = () => db.select().from(maintenancePlan).where(eq(maintenancePlan.id, planId)).get()!;
  expect(anchor().scheduleAnchorDate).toBe("2026-02-08");
  expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ id: saved.occurrenceId, dueDate: "2026-08-08" }]);
  expect(db.select().from(completion).all()).toHaveLength(0);
  expectOk(await seedPlan(later));
  expect(anchor().scheduleAnchorDate).toBe("2026-09-08");
});

it("rejects stale setup after a retarget, cadence change or retirement without recording work", async () => {
  const db = world.handle.db;
  const old = makeAsset(world);
  const next = makeAsset(world);
  const planId = makePlan(world, { assetId: old, rule: SIX_MONTHS, status: "paused" });
  const seed = { kind: "start_now" };
  const submit = (assetId: string, rule = SIX_MONTHS) => seedPlan({ planId, seed, expectedStart: { target: `asset:${assetId}`, rule } });
  const paused = (assetId: string, rule = SIX_MONTHS) => planFields(assetId, { rule, status: "paused" });
  const quarterly = { ...SIX_MONTHS, every: 3 };
  expectOk(await updatePlan({ planId, plan: paused(next) }));
  expect(expectFail(await submit(old)).error).toBe("plan_start_context_changed");
  expectOk(await updatePlan({ planId, plan: paused(next, quarterly) }));
  expect(expectFail(await submit(next)).error).toBe("plan_start_context_changed");
  writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, next)).run());
  expect(expectFail(await submit(next, quarterly)).error).toBe("plan_start_target_inactive");
  expect(expectFail(await seedPlan({ planId, seed })).error).toBe("plan_start_target_inactive");
  expect(db.select().from(maintenancePlan).where(eq(maintenancePlan.id, planId)).get()).toMatchObject({
    status: "paused", scheduleAnchorSource: "none", scheduleAnchorDate: null,
  });
  expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(0);
  expect(db.select().from(completion).all()).toHaveLength(0);
  expectOk(await updatePlan({ planId, plan: paused(old, quarterly), expectedTarget: `asset:${next}` }));
  expect(expectOk(await submit(old, quarterly)).dueDate).toBe("2026-12-08");
});

it("keeps every eligible room, system and supply searchable in a large household catalog", () => {
  const { db } = world.handle;
  const timestamps = { createdAtMs: world.clock.now(), updatedAtMs: world.clock.now() };
  writeTx(db, (tx) => {
    for (let i = 0; i < 215; i++) {
      const id = String(i);
      tx.insert(asset).values({ id, name: `Device ${id}`, category: "other", status: "installed", ...timestamps }).run();
      tx.insert(part).values({ id, name: `Supply ${id}`, unit: "pcs", trackingMode: "discrete", ...timestamps }).run();
    }
    tx.insert(system).values({ id: "system-a", name: "Electrical", kind: "electrical", ...timestamps }).run();
    tx.insert(location).values([
      { id: "property-a", name: "Home", slug: "home", kind: "property", ...timestamps },
      { id: "zone-a", name: "Garden", slug: "garden", kind: "zone", parentId: "property-a", ...timestamps },
    ]).run();
    tx.update(asset).set({ status: "retired" }).where(eq(asset.id, "0")).run();
    tx.update(part).set({ archivedAtMs: world.clock.now() }).where(eq(part.id, "0")).run();
  });
  const targets = listPlanTargets(db).map(option => option.value);
  expect(targets).toHaveLength(217);
  expect(targets).toEqual(expect.arrayContaining(["asset:99", "location:zone-a", "system:system-a"]));
  expect(targets).not.toContain("asset:0");
  expect(listPlanTargets(db).filter(option => option.label === "Whole property").map(option => option.value)).toEqual(["location:property-a"]);
  const materials = listMaterialOptions(db).map(option => option.value);
  expect(materials).toHaveLength(214);
  expect(materials).toContain("99");
  expect(materials).not.toContain("0");
});

it("keeps places and variant codes searchable without sharing serial numbers or guessing across devices", () => {
  const { db, sqlite } = world.handle;
  const first = makeAsset(world, { name: "Air cleaner" });
  const second = makeAsset(world, { name: "Air cleaner" });
  const { kitchen } = seedLocations(world.handle);
  const deviceId = "cleaner-device";
  const now = world.clock.now();
  writeTx(db, tx => {
    tx.update(asset).set({ locationId: kitchen, productCode: "SHOP-42" }).where(eq(asset.id, first)).run();
    tx.update(asset).set({ manufacturer: "Demo", modelName: "Breeze", productCode: "AX-24" })
      .where(eq(asset.id, second)).run();
    tx.insert(haDevice).values({
      deviceId, manufacturer: "Demo", model: "Breeze", modelCode: "AX-23", serialNumber: "Private serial",
      firstSeenMs: now, lastSeenMs: now,
    }).run();
  });
  linkDevice(world.handle, { assetId: first, deviceId, role: "status" });
  const hints = () => new Map(listPlanTargets(db).map(option => [option.value, option.hint]));
  const place = "Kitchen · Ground floor · Main house";
  const options = hints();
  expect(options.get(`asset:${first}`)).toBe(`${place} — Demo Breeze AX-23 SHOP-42`);
  expect(options.get(`asset:${second}`)).toBe("Demo Breeze AX-24");

  const queries = vi.spyOn(sqlite, "prepare");
  try {
    expect(listPlanTargets(db, { assetId: first, locationId: null, systemId: null })).toMatchObject([
      { value: `asset:${first}`, hint: place },
    ]);
    expect(queries.mock.calls.some(([sql]) => sql.includes("ha_device"))).toBe(false);
  } finally { queries.mockRestore(); }

  writeTx(db, tx => tx.update(haDevice).set({ removedAtMs: now }).where(eq(haDevice.deviceId, deviceId)).run());
  expect(hints().get(`asset:${first}`)).toBe(`${place} — SHOP-42`);
  writeTx(db, tx => tx.update(haDevice).set({ removedAtMs: null }).where(eq(haDevice.deviceId, deviceId)).run());
  linkDevice(world.handle, { assetId: second, deviceId });
  const shared = hints();
  expect(shared.get(`asset:${first}`)).toBe(`${place} — SHOP-42`);
  expect(shared.get(`asset:${second}`)).toBe("Demo Breeze AX-24");
});

function planFields(assetId: string, overrides: Record<string, unknown> = {}) {
  return {
    target: `asset:${assetId}`,
    title: "Replace the ventilation filters",
    description: null,
    procedureId: null,
    scheduleFormKind: "interval_from_completion" as const,
    rule: SIX_MONTHS,
    assignmentMode: "shared" as const,
    assigneeUserId: null,
    priority: "normal" as const,
    estimatedMinutes: 30,
    requiresProfessional: false,
    defaultProviderId: null,
    materials: [],
    status: "active" as const,
    ...overrides,
  };
}

describe("new work from a one-time receipt", () => {
  const date = "2026-09-08";
  const once = { scheduleFormKind: "one_off", rule: { v: 1, kind: "one_off" } };
  const seed = { kind: "user_chosen", date };
  const finish = (occurrenceId: string) => completeOccurrence(world.handle, world.ctx, {
    occurrenceId, requestId: "finish-" + occurrenceId, completedAtMs: world.clock.now(),
    performedByUserId: world.lucas.id, recordedByUserId: world.lucas.id, notes: "Previous visit",
  }).completion.id;

  async function original(unit = makeAsset(world), fields: Record<string, unknown> = {}) {
    const saved = expectOk(await createPlan({ plan: planFields(unit, { ...once, ...fields }), seed }));
    const completionId = finish(saved.firstOccurrenceId!);
    const source = readRepeatWork(world.handle.db, completionId)!;
    const request = {
      expectedAccountId: world.lucas.id, workRequestId: "repeat-request", seed,
      plan: planFields(unit, { ...once, title: source.title, target: source.target }),
      repeatWork: { completionId, review: source.review },
    };
    return { saved, unit, source, request, completionId };
  }

  it("uses the frozen title and target, checks duplicates across members and confirms the first save", async () => {
    const { db } = world.handle;
    const unit = makeAsset(world);
    const partId = makePart(world);
    addStock(world, partId, 3000);
    const { source, request, completionId, saved } = await original(unit, {
      title: "Check Válve", materials: [{ partId, qtyMilli: 1000, isRequired: true }],
      assignmentMode: "user", assigneeUserId: world.marja.id,
    });
    const before = db.select().from(stockTransaction).all();
    expect(source).toMatchObject({ title: "Check Válve", target: `asset:${unit}`, procedureVersionId: null,
      omittedInstructions: false, openTaskId: null });
    writeTx(db, tx => tx.update(maintenancePlan).set({ title: "New plan name" }).where(eq(maintenancePlan.id, saved.planId)).run());
    expect(readRepeatWork(db, completionId)).toEqual(source);
    const repeated = expectOk(await createPlan(request));
    expect(repeated.planId).not.toBe(saved.planId);
    expect(readRepeatWork(db, completionId)?.openTaskId).toBe(repeated.firstOccurrenceId);
    expect(db.select().from(maintenanceOccurrence).where(eq(maintenanceOccurrence.id, repeated.firstOccurrenceId!)).get())
      .toMatchObject({ title: source.title, assetId: unit, completionId: null, assignmentMode: "shared", serviceBookingId: null });
    expect(db.select().from(planMaterial).where(eq(planMaterial.planId, repeated.planId)).all()).toEqual([]);
    expect(db.select().from(stockTransaction).all()).toEqual(before);
    expect(db.select().from(completion).all()).toHaveLength(1);
    signIn(world.marja.id);
    expect(expectFail(await createPlan(request)).error).toBe("plan_linked_account_changed");
    const other = { ...request, plan: { ...request.plan, title: "CHECK   VA\u0301LVE" },
      expectedAccountId: world.marja.id, workRequestId: "other-member" };
    expect(expectFail(await createPlan(other))).toMatchObject({
      error: "plan_repeat_duplicate", details: { taskId: repeated.firstOccurrenceId },
    });
    signIn(world.lucas.id);
    voidCompletion(world.handle, world.ctx, { requestId: "void-work", completionId, reason: "Wrong date" });
    expect(readRepeatWork(db, completionId)).toBeNull();
    expect(expectFail(await createPlan({ ...request, workRequestId: "new-request" })).error).toBe("plan_repeat_changed");
    expect(expectOk(await createPlan(request))).toEqual(repeated);
    expect(expectFail(await createPlan({ ...request, plan: other.plan })).error).toBe("plan_work_request_conflict");
    const tasks = db.select().from(maintenanceOccurrence).all();
    expect(tasks).toHaveLength(2);
    expect(tasks.every(task => task.status === "pending" || task.status === "due")).toBe(true);
  });

  it("replays a finished repeat, rejects a stale draft and allows a newly reviewed repeat", async () => {
    const { db } = world.handle;
    const { request, completionId, source } = await original();
    // Both completions use the same clock instant. A date alone cannot identify the new work.
    const repeated = expectOk(await createPlan(request));
    expect(readRepeatWork(db, completionId)?.review).toBe(source.review);
    finish(repeated.firstOccurrenceId!);
    expect(expectOk(await createPlan(request))).toEqual(repeated);
    const other = { ...request, workRequestId: "second-draft" };
    expect(expectFail(await createPlan(other)).error).toBe("plan_repeat_changed");
    expect(db.select().from(maintenancePlan).all()).toHaveLength(2);
    const fresh = readRepeatWork(db, completionId)!;
    expect(fresh.review).not.toBe(source.review);
    expect(fresh.openTaskId).toBeNull();
    const next = expectOk(await createPlan({ ...other, repeatWork: { completionId, review: fresh.review } }));
    expect(readRepeatWork(db, completionId)?.openTaskId).toBe(next.firstOccurrenceId);
    expect(db.select().from(completion).all()).toHaveLength(2);
  });

  it("keeps a review valid when another target or a different task is completed", async () => {
    const { db } = world.handle;
    const { completionId, source, unit } = await original();
    await original(unit, { title: "Test a different part" });
    await original(makeAsset(world));
    expect(readRepeatWork(db, completionId)).toEqual(source);
  });

  it("points a second Ask me later request to its waiting schedule and allows another interval", async () => {
    const { db } = world.handle;
    const { request, unit } = await original();
    const waiting = { ...request, plan: planFields(unit), seed: { kind: "ask_later" } };
    const saved = expectOk(await createPlan(waiting));
    expect(saved.firstOccurrenceId).toBeNull();
    expect(expectOk(await createPlan(waiting))).toEqual(saved);
    signIn(world.marja.id);
    const second = { ...waiting, expectedAccountId: world.marja.id, workRequestId: "another-waiting",
      plan: planFields(unit, { title: "REPLACE   THE VENTILATION FILTERS" }) };
    expect(expectFail(await createPlan(second))).toMatchObject({
      error: "plan_repeat_duplicate", details: { waitingPlanId: saved.planId },
    });
    expect(db.select().from(maintenancePlan).all()).toHaveLength(2);
    const different = expectOk(await createPlan({ ...second, plan: planFields(unit, { rule: { ...SIX_MONTHS, every: 3 } }) }));
    expect(different.planId).not.toBe(saved.planId);
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(1);
    expect(db.select().from(completion).all()).toHaveLength(1);
  });

  it("requires one reviewed receipt, rejects changed targets and permits intentional edits before saving", async () => {
    const { db } = world.handle;
    const { request, completionId, unit, saved } = await original();
    expectFail(await createPlan({ ...request, workRequestId: undefined }));
    expectFail(await createPlan({ ...request, sourceFile: { id: "another", requestId: "repeat-file", page: null, expectedAccountId: world.lucas.id } }));
    expectFail(await createPlan({ ...request, expectedLinkedEquipmentId: unit, expectedProcedureVersionId: "other" }));
    expect(expectFail(await createPlan({ ...request, repeatWork: { completionId, review: "0".repeat(64) } })).error)
      .toBe("plan_repeat_changed");
    const next = makeAsset(world);
    const plan = planFields(next, { title: "Another inspection" });
    const planned = expectOk(await createPlan({ ...request, plan, seed: { kind: "first_due_date", date: "2026-09-30" } }));
    expect(planned.firstDueDate).toBe("2026-09-30");
    expect(expectFail(await createPlan({ ...request, plan, workRequestId: "same-edits" })).error).toBe("plan_repeat_duplicate");
    writeTx(db, tx => tx.update(maintenancePlan).set({ assetId: next }).where(eq(maintenancePlan.id, saved.planId)).run());
    expect(readRepeatWork(db, completionId)).toBeNull();
    expect(expectFail(await createPlan({ ...request, workRequestId: "other-request" })).error).toBe("plan_repeat_changed");
    expect(db.select().from(maintenancePlan).all()).toHaveLength(2);
  });

  it("keeps whole-property and system tasks distinct even with the same title", async () => {
    const { db } = world.handle;
    writeTx(db, tx => tx.insert(system).values({ id: "system-a", name: "Lighting", kind: "electrical",
      createdAtMs: world.clock.now(), updatedAtMs: world.clock.now() }).run());
    const house = await original(undefined, { target: "property:whole" });
    expect(house.source.target).toMatch(/^location:/);
    const lights = await original(undefined, { target: "system:system-a" });
    expect(lights.source.target).toBe("system:system-a");
    const saved = expectOk(await createPlan(house.request));
    expect(readRepeatWork(db, house.completionId)?.openTaskId).toBe(saved.firstOccurrenceId);
    expect(readRepeatWork(db, lights.completionId)?.openTaskId).toBeNull();
    writeTx(db, tx => tx.update(system).set({ name: "Garden lights" }).run());
    expect(expectFail(await createPlan({ ...lights.request, workRequestId: "renamed-system" })).error).toBe("plan_repeat_changed");
    expect(db.select().from(maintenancePlan).all()).toHaveLength(3);
  });

  it("allows manual work with an installed target, excluding replacements, partial outcomes and retired units", () => {
    const { db } = world.handle;
    const unit = makeAsset(world);
    const receipt = finish(makeOccurrence(world, { assetId: unit, dueDate: date }));
    expect(readRepeatWork(db, receipt)?.target).toBe(`asset:${unit}`);
    writeTx(db, tx => tx.update(completion).set({ outcome: "partial" }).run());
    expect(readRepeatWork(db, receipt)).toBeNull();
    writeTx(db, tx => tx.update(completion).set({ outcome: "done", isReplacement: true }).run());
    expect(readRepeatWork(db, receipt)).toBeNull();
    writeTx(db, tx => {
      tx.update(completion).set({ isReplacement: false }).run();
      tx.update(asset).set({ status: "retired" }).where(eq(asset.id, unit)).run();
    });
    expect(readRepeatWork(db, receipt)).toBeNull();
  });

  it("excludes recurring plans even if changed to a one-off after the next task is scheduled", async () => {
    const { db } = world.handle;
    const saved = expectOk(await createPlan({ plan: planFields(makeAsset(world)), seed: { kind: "first_due_date", date } }));
    const receipt = finish(saved.firstOccurrenceId!);
    expect(readRepeatWork(db, receipt)).toBeNull();
    writeTx(db, tx => tx.update(maintenancePlan).set({ scheduleKind: "one_off", recurrenceJson: JSON.stringify(once.rule) }).run());
    expect(readRepeatWork(db, receipt)).toBeNull();
  });

  it("omits superseded instructions and reviews a changed version separately from the work receipt", async () => {
    const { db } = world.handle;
    const unit = makeAsset(world);
    const guide = expectOk(await createProcedure({ title: "Valve procedure", sourceAssetId: unit,
      writtenSteps: [{ title: "Check the seal", bodyMd: null }] }));
    const { request, completionId, source } = await original(unit, { procedureId: guide.procedureId });
    expect(source.procedureVersionId).toBe(guide.versionId);
    const input = { ...request, plan: { ...request.plan, procedureId: guide.procedureId }, expectedProcedureVersionId: guide.versionId };
    expectFail(await createPlan({ ...input, expectedProcedureVersionId: undefined }));
    const other = makeAsset(world);
    expect(expectFail(await createPlan({ ...input, plan: { ...input.plan, target: `asset:${other}` } })).error)
      .toBe("plan_repeat_instructions_target");
    const published = expectOk(await saveProcedure({ procedureId: guide.procedureId, expectedVersionId: guide.versionId, content: {
      title: "Revised valve procedure", steps: [{ title: "Inspect both seals", isOptional: false, checklist: [] }],
      looseChecklist: [], tools: [], materials: [], equipmentNotes: [], references: [],
    } }));
    expect(readRepeatWork(db, completionId)).toMatchObject({ review: source.review, omittedInstructions: true, procedureVersionId: null });
    expect(expectFail(await createPlan(input))).toMatchObject({
      error: "task_instructions_changed", details: { expected: guide.versionId, current: { id: published.versionId } },
    });
    const task = expectOk(await createPlan({ ...request, plan: { ...request.plan, target: `asset:${other}` } }));
    expect(db.select().from(maintenanceOccurrence).where(eq(maintenanceOccurrence.id, task.firstOccurrenceId!)).get()?.procedureVersionId)
      .toBeNull();
    const updated = expectOk(await createPlan({ ...input, workRequestId: "use-current", expectedProcedureVersionId: published.versionId }));
    expect(db.select().from(maintenanceOccurrence).where(eq(maintenanceOccurrence.id, updated.firstOccurrenceId!)).get()?.procedureVersionId)
      .toBe(published.versionId);
    expect(db.select().from(completion).get()?.procedureVersionId).toBe(guide.versionId);
  });
});

describe("recurring schedules from a file", () => {
  function file(id = "manual", mime = "application/pdf") {
    const row = {
      id, kind: mime === "application/pdf" ? "pdf" as const : "other" as const,
      mime, byteSize: 64, originalFilename: `${id}.fixture`, storagePath: `test/${id}`, sha256: `sha-${id}`,
      caption: "  Care guide  ", createdAtMs: clock.now(), updatedAtMs: clock.now(),
    };
    writeTx(world.handle.db, tx => tx.insert(attachment).values(row).run());
    return row;
  }

  function careSetup() {
    const { db } = world.handle;
    const manual = file();
    const unitId = makeAsset(world);
    const pages = ["Check the seal every year.", "Clean the filter every three weeks.",
      "Inspect the vent every month.", "Inspect the vent every year.", "Suositellaan suodatinten vaihtamista 2 – 4 kk välein.",
      "Puhallin puhdistetaan noin kolmen viikon välein."];
    writeTx(db, tx => {
      tx.insert(attachmentLink).values({ id: "care", attachmentId: manual.id, entityKind: "asset", entityId: unitId, role: "manual" }).run();
      tx.insert(documentText).values({ attachmentId: manual.id, sha256: manual.sha256, extractorVersion: EXTRACTOR_VERSION, status: "ready",
        pagesJson: JSON.stringify(pages.map((text, i) => ({ page: i + 1, text }))), updatedAtMs: clock.now() }).run();
    });
    const suggestions = () => manualScheduleOptions(equipmentCare(db, unitId).items, unitId, "2026-09-08", clock.now(), world.tz);
    const choices = suggestions().slice(0, 2).map(item => item.choices[0]!.key);
    return { db, unitId, suggestions, request: { unitId, expectedAccountId: world.lucas.id, requestId: "several-plans", shared: false, choices } };
  }

  function familySetup() {
    const source = careSetup();
    const { db, unitId, request, suggestions } = source;
    const fresh = makeAsset(world, { name: "Twin" });
    const linked = makeAsset(world, { name: "Twin" });
    const variant = makeAsset(world);
    writeTx(db, tx => {
      for (const id of [unitId, fresh, linked, variant]) {
        tx.update(asset).set({ manufacturer: id === fresh ? " acme" : "Acme", modelName: id === variant ? "DX-2" : "DX-1" })
          .where(eq(asset.id, id)).run();
      }
      tx.insert(attachmentLink).values({ id: "sibling", entityId: linked, entityKind: "asset", role: "manual", attachmentId: "manual" }).run();
    });
    const matches = () => matchingScheduleUnits(db, unitId, suggestions());
    const batch = { ...request, alsoApply: matches().map(unit => unit.review) };
    return { ...source, matches, fresh, linked, variant, batch };
  }

  it("extends a manual reminder later without resetting its original unit, work or dates", async () => {
    const { db, request, unitId, fresh } = familySetup();
    const [original] = expectOk(await startManualSchedules({ ...request, choices: [request.choices[0]!] }));
    const saved = db.select().from(maintenancePlan).get()!;
    const extensions = () => reviewedManualOptions(db, equipmentCare(db, unitId).items, unitId, "2026-09-08", clock.now(), world.tz, true);
    expect(extensions()).toHaveLength(1);
    const offer = extensions()[0]!;
    const target = matchingScheduleUnits(db, unitId, [offer]).find(item => item.id === fresh)!;
    const input = { ...request, requestId: "add-later", choices: [offer.choices[0]!.key], otherUnitsOnly: true as const };
    expectFail(await startManualSchedules(input));
    expectFail(await startManualSchedules({ ...input, otherUnitsOnly: undefined, alsoApply: [target.review] }));
    const apply = { ...input, alsoApply: [target.review] };
    const plans = expectOk(await startManualSchedules(apply));
    expect(plans).toMatchObject([{ assetId: fresh, title: "Check the seal", firstDueDate: original!.firstDueDate }]);
    expect(expectOk(await startManualSchedules(apply))).toEqual(plans);
    expect(db.select().from(maintenancePlan).where(eq(maintenancePlan.id, saved.id)).get()).toEqual(saved);
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(2);
    expect(db.select().from(completion).all()).toHaveLength(0);
    expectFail(await startManualSchedules({ ...apply, requestId: "no-duplicates" }));
    writeTx(db, tx => tx.update(maintenancePlan).set({ requiresProfessional: true }).run());
    expect(extensions()).toEqual([]);
  });

  it("keeps explicitly selected page instructions and rechecks them before starting sibling work", async () => {
    const { db, unitId, request, fresh } = familySetup();
    const guide = expectOk(await createProcedure({ title: "Check the gasket", sourceFile: { id: "manual", page: 1 },
      writtenSteps: [{ title: "Check the surface", bodyMd: null }] }));
    const options = (extend = false) => reviewedManualOptions(db, equipmentCare(db, unitId).items,
      unitId, "2026-09-08", clock.now(), world.tz, extend);
    expect(options()[0]!.guides).toMatchObject([{ id: guide.versionId, steps: 1 }]);
    expect(options()[1]!.guides).toEqual([]);
    const steps = [{ choice: request.choices[0]!, version: guide.versionId }];
    const save = { ...request, instructions: steps };
    expectFail(await startManualSchedules({ ...save, instructions: [...steps, ...steps] }));
    expectFail(await startManualSchedules({ ...save, instructions: [{ choice: request.choices[1]!, version: guide.versionId }] }));
    const first = expectOk(await startManualSchedules(save));
    expect(first[0]?.procedureId).toBe(guide.procedureId);
    expect(first[1]?.procedureId).toBeUndefined();
    const offer = options(true)[0]!;
    const choice = offer.choices[0]!.key;
    const target = matchingScheduleUnits(db, unitId, [offer]).find(item => item.id === fresh)!;
    const extend = { ...request, requestId: "repeat-instructions", otherUnitsOnly: true as const, choices: [choice], alsoApply: [target.review] };
    expectFail(await startManualSchedules(extend));
    const withGuide = { ...extend, instructions: [{ choice, version: guide.versionId }] };
    expectOk(await startManualSchedules(withGuide));
    expect(db.select().from(maintenanceOccurrence).where(eq(maintenanceOccurrence.assetId, fresh)).get())
      .toMatchObject({ procedureVersionId: guide.versionId });
    writeTx(db, tx => tx.update(procedure).set({ archivedAtMs: clock.now() }).where(eq(procedure.id, guide.procedureId)).run());
    expect(options(true).some(item => item.source.page === 1)).toBe(false);
    expect(expectOk(await startManualSchedules(save))).toEqual(first);
  });

  it("starts reviewed reminders on matching units, links the manual once and never recreates removed links on retry", async () => {
    const { db, matches, batch, fresh, linked, unitId, variant } = familySetup();
    expect(matches()).toHaveLength(2);
    expect(matches()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: fresh, needsManual: true }), expect.objectContaining({ id: linked, needsManual: false }),
    ]));
    expect(new Set(batch.alsoApply).size).toBe(2);
    const result = expectOk(await startManualSchedules(batch));
    expect(result).toHaveLength(6);
    for (const id of [unitId, fresh, linked]) {
      const tasks = db.select().from(maintenancePlan).where(eq(maintenancePlan.assetId, id)).all();
      expect(tasks.map(plan => plan.title).sort()).toEqual(["Check the seal", "Clean the filter"]);
      expect(tasks.every(task => task.assigneeUserId === world.lucas.id && task.scheduleAnchorSource === "user_chosen")).toBe(true);
      expect(db.select().from(attachmentLink).where(eq(attachmentLink.entityId, id)).all()).toMatchObject([{ role: "manual", attachmentId: "manual" }]);
    }
    expect(db.select().from(attachmentLink).where(eq(attachmentLink.entityId, variant)).all()).toEqual([]);
    expect(db.select().from(planFileCitation).all().map(row => row.page).sort()).toEqual([1, 1, 1, 2, 2, 2]);
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(6);
    expect(db.select().from(completion).all()).toEqual([]);
    writeTx(db, tx => tx.delete(attachmentLink).where(eq(attachmentLink.entityId, fresh)).run());
    expect(expectOk(await startManualSchedules(batch))).toEqual(result);
    expect(expectFail(await startManualSchedules({ ...batch, alsoApply: batch.alsoApply.slice(1) })).error).toBe("plan_file_request_conflict");
    expect(db.select().from(attachmentLink).where(eq(attachmentLink.entityId, fresh)).all()).toHaveLength(0);
    expect(db.select().from(maintenancePlan).all()).toHaveLength(6);
  });

  it("can prepare a full set without duplicate tasks or sharing a completion", async () => {
    const { db, request, matches } = familySetup();
    for (let i = 0; i < 13; i++) {
      const id = makeAsset(world);
      writeTx(db, tx => tx.update(asset).set({ manufacturer: "Acme", modelName: "DX-1" }).where(eq(asset.id, id)).run());
    }
    const reviewed = matches();
    expect(reviewed).toHaveLength(15);
    const input = { ...request, alsoApply: reviewed.map(unit => unit.review) };
    const plans = expectOk(await startManualSchedules(input));
    expect(new Set(plans.map(plan => plan.planId)).size).toBe(32);
    expect(new Set(plans.map(plan => plan.firstOccurrenceId)).size).toBe(32);
    expect(db.select().from(attachmentLink).all()).toHaveLength(16);
    expect(db.select().from(completion).all()).toHaveLength(0);
    expect(expectOk(await startManualSchedules(input))).toEqual(plans);
  });

  it("does not extend a match for one guide to instructions from a second guide", async () => {
    const { db, batch, unitId, suggestions, matches } = familySetup();
    const extra = file("second");
    writeTx(db, tx => {
      tx.insert(attachmentLink).values({ id: "extra", attachmentId: extra.id, entityKind: "asset", entityId: unitId, role: "manual" }).run();
      tx.insert(documentText).values({ attachmentId: extra.id, sha256: extra.sha256, extractorVersion: EXTRACTOR_VERSION,
        status: "ready", pagesJson: JSON.stringify([{ page: 1, text: "Clean the grille every month." }]), updatedAtMs: clock.now() }).run();
    });
    const extraKey = suggestions().find(item => item.source.id === extra.id)!.choices[0]!.key;
    expect(matches().filter(row => row.fileId === extra.id)).toHaveLength(1);
    expect(expectFail(await startManualSchedules({ ...batch, choices: [batch.choices[0]!, extraKey] })).error).toBe("manual_schedules_changed");
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
  });

  it.each(["model", "manual", "name", "origin", "archived", "duplicate", "tampered", "refiled", "other role", "oversize"])(
    "rejects a changed or invalid matching unit before starting any schedule (%s)", async reason => {
      const { db, batch, linked, unitId, fresh } = familySetup();
      const different = file("new-guide");
      writeTx(db, tx => {
        if (reason === "model") tx.update(asset).set({ modelName: "DX-1X" }).where(eq(asset.id, linked)).run();
        if (reason === "name") tx.update(asset).set({ name: "Changed" }).where(eq(asset.id, fresh)).run();
        if (reason === "origin") tx.update(asset).set({ manufacturer: "unknown" }).where(eq(asset.id, unitId)).run();
        if (reason === "archived") tx.update(asset).set({ status: "retired" }).where(eq(asset.id, linked)).run();
        if (reason === "manual") tx.insert(attachmentLink).values({
          id: "other", entityId: linked, entityKind: "asset", role: "manual", attachmentId: different.id }).run();
        if (reason === "refiled") tx.delete(attachmentLink).where(eq(attachmentLink.id, "sibling")).run();
        if (reason === "other role") tx.update(attachmentLink).set({ role: "document" }).where(eq(attachmentLink.id, "sibling")).run();
      });
      if (reason === "duplicate") batch.alsoApply.push(batch.alsoApply[0]!);
      if (reason === "tampered") batch.alsoApply[0] = "d".repeat(64);
      if (reason === "oversize") batch.alsoApply = Array(16).fill(batch.alsoApply[0]);
      expectFail(await startManualSchedules(batch));
      expect(db.select().from(maintenancePlan).all()).toEqual([]);
      expect(db.select().from(attachmentLink).where(eq(attachmentLink.entityId, fresh)).all()).toEqual([]);
    });

  it("leaves paused work alone, permits another task and applies assignment independently of the unit count", async () => {
    const { db, batch, matches, linked } = familySetup();
    makePlan(world, { assetId: linked, title: "Check seal", status: "paused", rule: SIX_MONTHS });
    expect(matches().find(row => row.id === linked)!.keys).not.toContain(batch.choices[0]);
    expect(expectFail(await startManualSchedules(batch)).error).toBe("manual_schedules_changed");
    expect(db.select().from(maintenancePlan).all()).toHaveLength(1);
    const created = expectOk(await startManualSchedules({ ...batch, shared: true, choices: batch.choices.slice(1) }));
    expect(created).toHaveLength(3);
    const plans = db.select().from(maintenancePlan).where(eq(maintenancePlan.status, "active")).all();
    expect(plans.every(p => p.title === "Clean the filter" && p.assignmentMode === "shared" && !p.assigneeUserId)).toBe(true);
  });

  it("starts exactly the chosen work with its cited pages, calendar due dates and no invented history", async () => {
    const { db, request, suggestions, unitId } = careSetup();
    expect(suggestions().map(item => item.source.page)).toEqual([1, 2, 5, 6]);
    expect(suggestions().at(-1)?.approximate).toBe(true);
    const result = expectOk(await startManualSchedules(request));
    expect(result.map(item => item.firstDueDate)).toEqual(["2027-09-08", "2026-09-29"]);
    expect(db.select().from(maintenancePlan).all()).toMatchObject([1, 2].map(() => ({
      assetId: unitId, assigneeUserId: world.lucas.id, assignmentMode: "user", scheduleAnchorDate: "2026-09-08", scheduleAnchorSource: "user_chosen",
    })));
    expect(db.select().from(planFileCitation).all().map(row => row.page)).toEqual([1, 2]);
    expect(db.select().from(completion).all()).toEqual([]);
    expect(suggestions().map(item => item.source.page)).toEqual([5, 6]);
    expect(expectFail(await startManualSchedules({ ...request, requestId: "independent" })).error).toBe("manual_schedules_changed");
    expect(expectFail(await startManualSchedules({ ...request, shared: true })).error).toBe("plan_file_request_conflict");
    signIn(world.marja.id);
    expect(expectFail(await startManualSchedules(request)).error).toBe("plan_file_account_changed");
    signIn(world.lucas.id);
    clock.set(Date.parse("2026-09-09T10:00:00+03:00"));
    expect(expectOk(await startManualSchedules(request))).toEqual(result);
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(2);
  });

  it("requires a single deliberate range choice, validating all suggestions before starting any", async () => {
    const { db, request, suggestions } = careSetup();
    const range = suggestions().find(item => item.source.page === 5)!.choices;
    expect(range.map(c => c.rule.every)).toEqual([2, 3, 4]);
    const choices = request.choices;
    for (const invalid of [[], [choices[0], choices[0]], [choices[0], "0".repeat(64)], range.map(c => c.key)]) {
      expectFail(await startManualSchedules({ ...request, choices: invalid }));
    }
    expect(db.select().from(maintenancePlan).all()).toEqual([]);
    const result = expectOk(await startManualSchedules({ ...request, choices: [range[1]!.key], shared: true }));
    expect(result[0]?.firstDueDate).toBe("2026-12-08");
    expect(db.select().from(maintenancePlan).all()).toMatchObject([{ assignmentMode: "shared", assigneeUserId: null }]);
  });

  it("refuses stale dates, a partial duplicate, changed equipment and a manual that was unlinked", async () => {
    const { db, request, unitId } = careSetup();
    const check = async () => expect(expectFail(await startManualSchedules(request)).error).toBe("manual_schedules_changed");
    clock.set(Date.parse("2026-09-09T00:01:00+03:00"));
    await check();
    clock.set(Date.parse(START));
    writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, unitId)).run());
    await check();
    writeTx(db, tx => tx.update(asset).set({ status: "installed" }).where(eq(asset.id, unitId)).run());
    writeTx(db, tx => tx.update(attachmentLink).set({ role: "document" }).run());
    await check();
    writeTx(db, tx => tx.update(attachmentLink).set({ role: "manual" }).run());
    expectOk(await startManualSchedules({ ...request, requestId: "another-person", choices: request.choices.slice(1) }));
    await check();
    expect(db.select().from(maintenancePlan).all()).toHaveLength(1);
  });

  function input(assetId: string, fileId: string, page: number | null) {
    return {
      plan: planFields(assetId), seed: { kind: "start_now" as const },
      sourceFile: { id: fileId, page, expectedAccountId: world.lucas.id, requestId: "fixture-file-plan" },
    };
  }

  it("catches duplicate reminders across independent drafts without merging different targets, pages or intervals", async () => {
    const { db } = world.handle;
    const manual = file();
    const first = makeAsset(world);
    const second = makeAsset(world);
    const request = input(first, manual.id, 2);
    const otherSource = (key: string) => ({ ...request.sourceFile, requestId: key });
    const created = expectOk(await createPlan(request));
    const retry = { ...request, plan: { ...request.plan, title: " REPLACE  the ventilation Filters " },
      sourceFile: otherSource("second-draft") };
    const refusal = expectFail(await createPlan(retry));
    expect(refusal).toMatchObject({ error: "plan_file_duplicate",
      details: { planId: created.planId, paused: false, review: expect.any(String) } });
    expect(db.select().from(maintenancePlan).all()).toHaveLength(1);
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(1);
    const reviewedDuplicate = (refusal.details as { review: string }).review;
    const confirmed = { ...retry, sourceFile: { ...retry.sourceFile, reviewedDuplicate } };
    const another = expectOk(await createPlan(confirmed));
    expect(another.planId).not.toBe(created.planId);
    expect(expectOk(await createPlan(confirmed))).toEqual(another);
    expect(expectFail(await createPlan({ ...confirmed, sourceFile: { ...confirmed.sourceFile, requestId: "third-draft" } })))
      .toMatchObject({ error: "plan_file_duplicate" });
    expect(expectFail(await createPlan(retry)).error).toBe("plan_file_request_conflict");
    expectOk(await createPlan({ ...request, plan: planFields(second), sourceFile: otherSource("other-equipment") }));
    expectOk(await createPlan({ ...request, sourceFile: { ...otherSource("other-page"), page: 3 } }));
    expectOk(await createPlan({ ...request, plan: planFields(first, { rule: { ...SIX_MONTHS, every: 2 } }),
      sourceFile: otherSource("other-interval") }));
    expect(db.select().from(maintenancePlan).all()).toHaveLength(5);
    expect(db.select().from(completion).all()).toHaveLength(0);
  });

  it("keeps the selected month-end first due date and source; later tasks follow the real completion", async () => {
    const { db } = world.handle;
    const assetId = makeAsset(world);
    const rule = { ...SIX_MONTHS, every: 1 };
    const manual = file();
    const request = { ...input(assetId, manual.id, 2), plan: planFields(assetId, { rule }),
      seed: { kind: "first_due_date", date: "2026-12-31" } };
    const dates = expectOk(await previewSchedule({ rule, firstDueDate: request.seed.date }));
    expect(dates.entries.map(entry => entry.dueDate)).toEqual(["2026-12-31", "2027-01-31", "2027-02-28"]);
    const created = expectOk(await createPlan(request));
    expect(created.firstDueDate).toBe("2026-12-31");
    const id = created.firstOccurrenceId!;
    expect(expectOk(await createPlan(request))).toEqual(created);
    expect(expectFail(await createPlan({ ...request, seed: { ...request.seed, date: "2026-12-30" } })).error).toBe("plan_file_request_conflict");
    expect(expectFail(await seedPlan({ planId: created.planId, seed: request.seed })).error).toBe("plan_start_changed");
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ id, dueDate: "2026-12-31", originalDueDate: "2026-12-31" }]);
    expect(loadTaskDetail(db, id)?.chosenFirstDue).toBe(true);
    expect(loadPlanDetail(db, created.planId)).toMatchObject({ chosenFirstDue: "2026-12-31", scheduleAnchorSource: "user_chosen", lastCompletion: null });
    expect(db.select().from(completion).all()).toHaveLength(0);
    expect(db.select().from(stockTransaction).all()).toHaveLength(0);

    world.clock.advanceToLocal("2027-01-04T11:00", world.tz);
    const closed = completeOccurrence(world.handle, world.ctx, { occurrenceId: id, requestId: "first-inspection", completedAtMs: world.clock.now(),
      performedByUserId: world.lucas.id, recordedByUserId: world.lucas.id });
    expect(closed.next?.dueDate).toBe("2027-02-04");
    const next = loadTaskDetail(db, closed.next!.id)!;
    expect(next.chosenFirstDue).toBe(false);
    expect(loadTaskDetail(db, id)?.chosenFirstDue).toBe(true);
    expect(readPlanFileCitation(db, next.planId)).toMatchObject({ fileId: manual.id, page: 2 });
    expect(loadPlanDetail(db, created.planId)).toMatchObject({ chosenFirstDue: null, scheduleAnchorDate: "2027-01-04", scheduleAnchorSource: "completion" });

    voidCompletion(world.handle, world.ctx, { requestId: "void-first-inspection", completionId: closed.completion.id, reason: "Wrong date" });
    expect(loadPlanDetail(db, created.planId)).toMatchObject({ chosenFirstDue: "2026-12-31", scheduleAnchorDate: "2026-12-31",
      scheduleAnchorSource: "user_chosen", openOccurrence: { id, dueDate: "2026-12-31" } });
  });

  it("offers a direct first deadline only for an unstarted completion interval, including guarded setup", async () => {
    const { db } = world.handle;
    const unit = makeAsset(world);
    const seed = { kind: "first_due_date", date: "2026-12-31" };
    const fixed = { v: 1, kind: "fixed_monthly", months: [12], dayOfMonth: 31 };
    for (const rule of [fixed, { v: 1, kind: "one_off" }]) {
      expect(expectFail(await createPlan({ plan: planFields(unit, { rule, scheduleFormKind: rule.kind }), seed })).error).toBe("first_due_interval_required");
      expect(expectFail(await previewSchedule({ rule, firstDueDate: seed.date })).error).toBe("invalid_request");
    }
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
    const planId = makePlan(world, { assetId: unit, rule: SIX_MONTHS, status: "paused" });
    const expectedStart = { target: `asset:${unit}`, rule: SIX_MONTHS };
    const submit = { planId, expectedStart, seed, idempotencyKey: "confirm-first-due-setup" };
    expect(expectFail(await seedPlan({ ...submit, seed: { kind: seed.kind } })).error).toBe("seed_date_required");
    const result = expectOk(await seedPlan(submit));
    expect(result.dueDate).toBe(seed.date);
    expect(expectOk(await seedPlan(submit))).toEqual(result);
    signIn(world.marja.id);
    expect(expectFail(await seedPlan({ ...submit, seed: { ...seed, date: "2027-01-01" }, idempotencyKey: "peer-first-due-setup" })).error).toBe("plan_start_changed");
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(1);
  });

  it("saves the first whole-property schedule atomically and keeps its target through a later model import", async () => {
    const { db } = world.handle;
    const manual = file();
    const [option] = listPlanTargets(db);
    expect(listPlanTargets(db)).toEqual([expect.objectContaining({ label: "Whole property", value: option!.value })]);
    expect(db.select().from(location).all()).toEqual([]);
    const plan = planFields("", { target: option!.value });
    const request = { ...input("", manual.id, 2), plan };
    signIn(world.marja.id);
    expect(expectFail(await createPlan(request)).error).toBe("plan_file_account_changed");
    signIn(world.lucas.id);
    expect(expectFail(await createPlan({ ...request, sourceFile: { ...request.sourceFile, id: "missing-drawing" } })).error).toBe("plan_file_unavailable");
    expect(db.select().from(location).all()).toEqual([]);

    const created = expectOk(await createPlan(request));
    const [root] = db.select().from(location).all();
    expect(root).toMatchObject({ kind: "property", parentId: null, modelRevisionId: null, createdBy: world.lucas.id });
    const manifest = loadManifest(FIXTURE_DIR);
    const registered = registerRevision(world.handle, {
      modelId: manifest.modelId, fingerprint: "whole-property-fixture", dir: FIXTURE_DIR,
      manifest, diagnostics: [], assetFiles: new Map(), lock: null,
    }, world.lucas.id);
    expect(db.select().from(location).where(eq(location.kind, "property")).all()).toMatchObject([
      { id: root!.id, modelRevisionId: registered.revisionId },
    ]);
    const buildings = db.select().from(location).where(eq(location.kind, "building")).all();
    expect(buildings).toHaveLength(manifest.buildings.length);
    expect(buildings.every(building => building.parentId === root!.id)).toBe(true);
    expect(listPlanTargets(db).filter(target => target.wholeProperty).map(target => target.value)).toEqual([`location:${root!.id}`]);
    expect(expectOk(await createPlan(request))).toEqual(created);
    const snapshot = { locationId: root!.id, assetId: null, systemId: null };
    expect(db.select().from(maintenancePlan).all()).toMatchObject([{ id: created.planId, ...snapshot }]);
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ id: created.firstOccurrenceId, ...snapshot }]);
    expect(readPlanFileCitation(db, created.planId)).toMatchObject({ fileId: manual.id, page: 2 });
    expect(readSourceSchedules(db, { fileId: manual.id })).toMatchObject([{ target: "Whole property", page: 2 }]);

    // Another member selected the same option before a persistent root existed.
    signIn(world.marja.id);
    const other = expectOk(await createPlan({ plan: { ...plan, title: "Check outdoor drains", scheduleFormKind: "one_off", rule: { v: 1, kind: "one_off" } },
      seed: { kind: "user_chosen", date: "2026-09-10" } }));
    expect(db.select().from(maintenanceOccurrence).where(eq(maintenanceOccurrence.id, other.firstOccurrenceId!)).get()).toMatchObject(snapshot);
    expect(db.select().from(location).where(eq(location.kind, "property")).all()).toHaveLength(1);
    expect(db.select().from(completion).all()).toEqual([]);
  });

  it("refuses a parked whole-property choice after competing legacy roots appear", async () => {
    const { db } = world.handle;
    const option = listPlanTargets(db)[0]!;
    const timestamps = { createdAtMs: clock.now(), updatedAtMs: clock.now() };
    writeTx(db, tx => tx.insert(location).values([
      { id: "one", kind: "property", name: "First property", slug: "one", ...timestamps },
      { id: "two", kind: "property", name: "Second property", slug: "two", ...timestamps },
    ]).run());
    expect(listPlanTargets(db).filter(target => target.wholeProperty)).toEqual([]);
    expect(expectFail(await createPlan({ plan: planFields("", { target: option.value }), seed: { kind: "start_now" } })).error).toBe("whole_property_unavailable");
    expect(db.select().from(maintenancePlan).all()).toEqual([]);
    expect(db.select().from(location).all()).toHaveLength(2);
  });

  it("uses the originating unit on a shared manual, checks it at save, and never swaps it on retry", async () => {
    const { db } = world.handle;
    const manual = file();
    const a = makeAsset(world, { name: "Pump" });
    const b = makeAsset(world, { name: "Pump" });
    const link = (entityId: string) => writeTx(db, tx => tx.insert(attachmentLink).values({
      id: entityId, attachmentId: manual.id, entityKind: "asset", entityId, role: "manual",
    }).run());
    link(a);
    link(b);
    const start = input(b, manual.id, 4);
    const request = { ...start, expectedLinkedEquipmentId: b, sourceFile: { ...start.sourceFile, fromEquipmentId: b } };
    expect(expectFail(await createPlan({ ...request, plan: planFields(a) })).error).toBe("invalid_request");
    expect(expectFail(await createPlan({ ...request, expectedLinkedEquipmentId: undefined })).error).toBe("invalid_request");
    expect(expectFail(await createPlan({ ...request, sourceFile: { ...request.sourceFile, fromEquipmentId: a } })).error).toBe("invalid_request");
    signIn(world.marja.id);
    expect(expectFail(await createPlan(request)).error).toBe("plan_file_account_changed");
    signIn(world.lucas.id);
    writeTx(db, tx => tx.delete(attachmentLink).where(eq(attachmentLink.id, b)).run());
    expect(expectFail(await createPlan(request))).toMatchObject({
      error: "plan_linked_equipment_changed", details: { linkedEquipmentIds: [a] },
    });
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
    link(b);
    const saved = expectOk(await createPlan(request));
    writeTx(db, tx => tx.delete(attachmentLink).where(eq(attachmentLink.id, b)).run());
    expect(expectOk(await createPlan(request))).toEqual(saved);
    expect(expectFail(await createPlan({ ...request, sourceFile: start.sourceFile })).error).toBe("plan_file_request_conflict");
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ assetId: b }]);
    expect(db.select().from(completion).all()).toHaveLength(0);
  });

  it("rechecks the sole equipment link on save, with replay preceding any later change of filing", async () => {
    const { db } = world.handle;
    const manual = file();
    const original = makeAsset(world, { name: "Pump" });
    const other = makeAsset(world, { name: "Pump" });
    const link = (entityId: string) => writeTx(db, tx => tx.insert(attachmentLink).values({
      id: entityId, attachmentId: manual.id, entityKind: "asset", entityId, role: "manual",
    }).run());
    link(original);
    const request = { ...input(original, manual.id, 4), expectedLinkedEquipmentId: original };
    expect(expectFail(await createPlan({ ...request, expectedLinkedEquipmentId: other })).error).toBe("invalid_request");
    link(other);
    expect(expectFail(await createPlan(request))).toMatchObject({
      error: "plan_linked_equipment_changed", details: { linkedEquipmentIds: [original, other].sort() },
    });
    writeTx(db, tx => tx.delete(attachmentLink).where(eq(attachmentLink.id, original)).run());
    expect(expectFail(await createPlan(request))).toMatchObject({
      error: "plan_linked_equipment_changed", details: { linkedEquipmentIds: [other] },
    });
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
    const reviewed = { ...request, plan: planFields(other), expectedLinkedEquipmentId: other };
    const created = expectOk(await createPlan(reviewed));
    writeTx(db, tx => tx.delete(attachmentLink).where(eq(attachmentLink.id, other)).run());
    expect(expectOk(await createPlan(reviewed))).toEqual(created);
    expect(expectFail(await createPlan({ ...reviewed, expectedLinkedEquipmentId: undefined })).error).toBe("plan_file_request_conflict");
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ assetId: other }]);
    expect(db.select().from(completion).all()).toHaveLength(0);
  });

  it("keeps the inferred task target bound to the exact published instructions and the submitting account", async () => {
    const { db } = world.handle;
    const manual = file();
    const unit = makeAsset(world);
    const instructions = expectOk(await createProcedure({
      title: "Clean filter", sourceFile: { id: manual.id, page: 1 }, writtenSteps: [{ title: "Rinse filter", bodyMd: null }],
    }));
    const request = {
      expectedAccountId: world.lucas.id, expectedProcedureVersionId: instructions.versionId, expectedLinkedEquipmentId: unit,
      expectedEquipmentStatus: "installed", seed: { kind: "user_chosen", date: "2026-09-10" },
      plan: planFields(unit, { procedureId: instructions.procedureId, scheduleFormKind: "one_off", rule: { v: 1, kind: "one_off" } }),
    };
    expect(expectFail(await createPlan({ ...request, expectedAccountId: world.marja.id })).error).toBe("plan_linked_account_changed");
    expect(expectFail(await createPlan({ ...request, expectedProcedureVersionId: undefined })).error).toBe("invalid_request");
    expect(expectFail(await createPlan(request))).toMatchObject({
      error: "plan_linked_equipment_changed", details: { linkedEquipmentIds: [] },
    });
    writeTx(db, tx => tx.insert(attachmentLink).values({
      id: "unit", attachmentId: manual.id, entityKind: "asset", entityId: unit, role: "manual",
    }).run());
    expectOk(await createPlan(request));
    writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, unit)).run());
    expect(expectFail(await createPlan(request)).error).toBe("equipment_unavailable");
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ assetId: unit, procedureVersionId: instructions.versionId }]);
  });

  it("keeps the unit that opened shared instructions and never falls back to another filing", async () => {
    const { db } = world.handle;
    const manual = file();
    const a = makeAsset(world, { name: "Pump" });
    const b = makeAsset(world, { name: "Pump" });
    const instructions = expectOk(await createProcedure({
      title: "Rinse filter", sourceFile: { id: manual.id, page: 1 }, writtenSteps: [{ title: "Rinse", bodyMd: null }],
    }));
    writeTx(db, tx => tx.insert(attachmentLink).values([
      { id: "first", attachmentId: manual.id, entityKind: "asset", entityId: a, role: "manual" },
      { id: "second", attachmentId: manual.id, entityKind: "asset", entityId: b, role: "manual" },
    ]).run());
    const request = {
      expectedAccountId: world.lucas.id, expectedProcedureVersionId: instructions.versionId, expectedLinkedEquipmentId: b,
      instructionOriginId: b, expectedEquipmentStatus: "installed", seed: { kind: "user_chosen", date: "2026-09-10" },
      plan: planFields(b, { procedureId: instructions.procedureId, scheduleFormKind: "one_off", rule: { v: 1, kind: "one_off" } }),
    };
    // An ordinary start in the procedure library still requires an unambiguous filing.
    expect(expectFail(await createPlan({ ...request, instructionOriginId: undefined }))).toMatchObject({
      error: "plan_linked_equipment_changed", details: { linkedEquipmentIds: [a, b].sort() },
    });
    for (const change of [
      { instructionOriginId: a }, { expectedLinkedEquipmentId: undefined }, { expectedProcedureVersionId: undefined },
      { plan: { ...request.plan, target: `asset:${a}` } }, { sourceFile: input(b, manual.id, 1).sourceFile },
    ]) {
      expect(expectFail(await createPlan({ ...request, ...change })).error).toBe("invalid_request");
    }
    signIn(world.marja.id);
    expect(expectFail(await createPlan(request)).error).toBe("plan_linked_account_changed");
    signIn(world.lucas.id);
    const draft = { ...request, idempotencyKey: "shared-instructions-task" };
    const saved = expectOk(await createPlan(draft));
    writeTx(db, tx => tx.delete(attachmentLink).where(eq(attachmentLink.id, "second")).run());
    expect(expectOk(await createPlan(draft))).toEqual(saved);
    expect(expectFail(await createPlan(request))).toMatchObject({
      error: "plan_linked_equipment_changed", details: { linkedEquipmentIds: [a] },
    });
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ assetId: b, procedureVersionId: instructions.versionId }]);
    expect(db.select().from(planFileCitation).all()).toEqual([]);
    expect(db.select().from(completion).all()).toEqual([]);
  });

  it("checks current instructions, authorship and replacement before scheduling from a shared file", async () => {
    const { db } = world.handle;
    const manual = file();
    const original = makeAsset(world);
    const other = makeAsset(world);
    const sourceFile = { id: manual.id, page: 1 };
    const writtenSteps = [{ title: "Clean filter", bodyMd: null }];
    const shared = expectOk(await createProcedure({ title: "Shared care", sourceFile, writtenSteps }));
    const authored = expectOk(await createProcedure({ title: "Individual care", sourceFile, writtenSteps, sourceAssetId: other }));
    writeTx(db, tx => tx.insert(attachmentLink).values([
      { id: "first", attachmentId: manual.id, entityKind: "asset", entityId: original, role: "manual" },
      { id: "second", attachmentId: manual.id, entityKind: "asset", entityId: other, role: "document" },
    ]).run());
    const request = {
      expectedAccountId: world.lucas.id, expectedProcedureVersionId: shared.versionId, expectedLinkedEquipmentId: original,
      instructionOriginId: original, expectedEquipmentStatus: "installed", seed: { kind: "start_now" },
      plan: planFields(original, { procedureId: shared.procedureId }),
    };
    expect(expectFail(await createPlan({ ...request, expectedProcedureVersionId: authored.versionId })).error)
      .toBe("task_instructions_changed");
    expect(expectFail(await createPlan({ ...request, expectedProcedureVersionId: authored.versionId,
      plan: planFields(original, { procedureId: authored.procedureId }) }))).toMatchObject({
      error: "plan_linked_equipment_changed", details: { linkedEquipmentIds: [] },
    });
    // A replacement may be recorded even when the old status still says installed.
    writeTx(db, tx => tx.update(asset).set({ replacedByAssetId: other }).where(eq(asset.id, original)).run());
    expect(expectFail(await createPlan(request))).toMatchObject({
      error: "plan_linked_equipment_changed", details: { linkedEquipmentIds: [other] },
    });
    expect(db.select().from(maintenancePlan).all()).toEqual([]);
    writeTx(db, tx => tx.update(asset).set({ replacedByAssetId: null }).where(eq(asset.id, original)).run());
    expectOk(await createPlan(request));
    writeTx(db, tx => tx.update(procedure).set({ archivedAtMs: clock.now() }).where(eq(procedure.id, shared.procedureId)).run());
    expect(expectFail(await createPlan(request)).error).toBe("task_instructions_changed");
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ assetId: original, procedureVersionId: shared.versionId }]);
    expect(db.select().from(planFileCitation).all()).toEqual([]);
  });

  it("binds reused steps to the exact page, equipment and account, and replays the reviewed version", async () => {
    const { db } = world.handle;
    const manual = file();
    const otherFile = file("second-guide");
    const unit = makeAsset(world, { name: "Pump" });
    const other = makeAsset(world, { name: "Pump" });
    const sourceFile = { id: manual.id, page: 2 };
    const writtenSteps = [{ title: "Clean filter", bodyMd: null }];
    const opened = expectOk(await createProcedure({ title: "Clean pump", sourceFile, sourceAssetId: unit, writtenSteps }));
    expectOk(await createProcedure({ title: "Still drafting", sourceFile }));
    expectOk(await createProcedure({ title: "Entire manual", sourceFile: { ...sourceFile, page: null }, writtenSteps }));
    expectOk(await createProcedure({ title: "Different manual", sourceFile: { ...sourceFile, id: otherFile.id }, writtenSteps }));
    expect(readScheduleFileStart(db, manual.id, 2)?.instructions).toEqual([{
      procedureId: opened.procedureId, title: "Clean pump", sourceAssetId: unit, id: opened.versionId, version: 1, steps: 1,
    }]);
    expect(readScheduleFileStart(db, manual.id, null)?.instructions).toEqual([]);
    const request = {
      ...input(unit, manual.id, 2), expectedLinkedEquipmentId: unit, expectedProcedureVersionId: opened.versionId,
      plan: planFields(unit, { procedureId: opened.procedureId }),
    };
    const source = request.sourceFile;
    signIn(world.marja.id);
    expect(expectFail(await createPlan(request)).error).toBe("plan_file_account_changed");
    signIn(world.lucas.id);
    expect(expectFail(await createPlan(request)).error).toBe("plan_linked_equipment_changed");
    writeTx(db, tx => tx.insert(attachmentLink).values({
      id: "pump", attachmentId: manual.id, entityKind: "asset", entityId: unit, role: "manual",
    }).run());
    for (const altered of [
      { sourceFile: { ...source, page: 3 } }, { sourceFile: { ...source, id: otherFile.id } },
      { plan: planFields(other, { procedureId: opened.procedureId }), expectedLinkedEquipmentId: undefined },
    ]) {
      expect(expectFail(await createPlan({ ...request, ...altered }))).toMatchObject({
        error: "task_instructions_changed", details: { current: null },
      });
    }
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
    const saved = expectOk(await createPlan(request));
    writeTx(db, tx => tx.update(procedure).set({ archivedAtMs: clock.now() }).where(eq(procedure.id, opened.procedureId)).run());
    expect(readScheduleFileStart(db, manual.id, 2)?.instructions).toEqual([]);
    expect(expectOk(await createPlan(request))).toEqual(saved);
    expect(expectFail(await createPlan({ ...request, expectedProcedureVersionId: undefined })).error).toBe("plan_file_request_conflict");
    expect(expectFail(await createPlan({ ...request, sourceFile: { ...source, requestId: "another-draft" } })).error)
      .toBe("task_instructions_changed");
    expect(readPlanFileCitation(db, saved.planId)).toMatchObject({ fileId: manual.id, page: 2 });
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ assetId: unit, procedureVersionId: opened.versionId }]);
    expect(db.select().from(completion).all()).toHaveLength(0);
  });

  it("requires another choice after republishing and only offers replacements still citing the page", async () => {
    const { db } = world.handle;
    const manual = file();
    const unit = makeAsset(world);
    const opened = expectOk(await createProcedure({ title: "Inspect pump", sourceFile: { id: manual.id, page: 4 },
      writtenSteps: [{ title: "Read gauge", bodyMd: null }] }));
    const request = { ...input(unit, manual.id, 4), expectedProcedureVersionId: opened.versionId,
      plan: planFields(unit, { procedureId: opened.procedureId }) };
    const reference = { kind: "manual" as const, label: "Care guide", attachmentId: manual.id, pageFrom: 3, pageTo: 5 };
    const content = {
      title: "Inspect gauge", steps: [{ title: "Read pressure", isOptional: false, checklist: [] }],
      looseChecklist: [], tools: [], materials: [], equipmentNotes: [], references: [reference, reference],
    };
    const updated = expectOk(await saveProcedure({ procedureId: opened.procedureId, expectedVersionId: opened.versionId, content }));
    const current = readScheduleFileStart(db, manual.id, 4)?.instructions;
    expect(current).toMatchObject([{ id: updated.versionId, version: 2, title: "Inspect gauge", steps: 1 }]);
    expect(readScheduleFileStart(db, manual.id, 6)?.instructions).toEqual([]);
    expect(expectFail(await createPlan(request))).toMatchObject({
      error: "task_instructions_changed", details: { expected: opened.versionId, current: current![0] },
    });
    expectOk(await saveProcedure({ procedureId: opened.procedureId, expectedVersionId: updated.versionId,
      content: { ...content, references: [{ ...reference, pageFrom: 5 }] } }));
    expect(expectFail(await createPlan({ ...request, expectedProcedureVersionId: updated.versionId }))).toMatchObject({
      error: "task_instructions_changed", details: { expected: updated.versionId, current: null },
    });
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
  });

  it("uses only the exact file's distinct installed equipment filings, and accepts an explicit different target", async () => {
    const { db } = world.handle;
    const manual = file();
    const other = file("other-manual");
    const related = makeAsset(world);
    const retired = makeAsset(world);
    const alternative = makeAsset(world);
    writeTx(db, tx => {
      tx.update(asset).set({ status: "retired" }).where(eq(asset.id, retired)).run();
      tx.insert(attachmentLink).values([
        { id: "related", attachmentId: manual.id, entityKind: "asset", entityId: related, role: "manual" },
        { id: "legacy", attachmentId: manual.id, entityKind: "asset", entityId: related, role: null },
        { id: "retired", attachmentId: manual.id, entityKind: "asset", entityId: retired, role: "document" },
        { id: "photo", attachmentId: manual.id, entityKind: "asset", entityId: alternative, role: "close_up" },
        { id: "other", attachmentId: other.id, entityKind: "asset", entityId: alternative, role: "manual" },
        { id: "project", attachmentId: manual.id, entityKind: "project", entityId: alternative, role: "document" },
      ]).run();
    });
    const citation = { fileId: manual.id, name: "Care guide", page: 7 };
    expect(readScheduleFileStart(db, manual.id, 7)).toEqual({ ...citation, linkedEquipmentIds: [related], instructions: [] });
    // The scan was just uploaded and has no index. The displayed page is valid input immediately.
    const created = expectOk(await createPlan(input(alternative, manual.id, 7)));
    const task = db.select().from(maintenanceOccurrence).where(eq(maintenanceOccurrence.id, created.firstOccurrenceId!)).get()!;
    expect(task).toMatchObject({ planId: created.planId, assetId: alternative, procedureVersionId: null });
    expect(readPlanFileCitation(db, task.planId)).toEqual(citation);
    expect(created.firstDueDate).toBe("2027-03-08");
    expect(db.select().from(procedure).all()).toHaveLength(0);
    expect(db.select().from(completion).all()).toHaveLength(0);
    expectOk(await updatePlan({ planId: created.planId, plan: planFields(alternative, { title: "New title" }) }));
    writeTx(db, tx => tx.update(attachment).set({ caption: " " }).where(eq(attachment.id, manual.id)).run());
    expect(readPlanFileCitation(db, created.planId)).toEqual({ ...citation, name: manual.originalFilename });
    expect(() => writeTx(db, tx => tx.delete(attachment).where(eq(attachment.id, manual.id)).run())).toThrow();
  });

  it("finds schedules by the cited file across pages and the whole file, preserving the actual target and current setup state", async () => {
    const { db } = world.handle;
    const manual = file();
    const other = file("other-edition");
    const downstairs = makeAsset(world, { name: "Heat pump" });
    const upstairs = makeAsset(world, { name: "Heat pump" });
    const systemId = "ventilation";
    const timestamps = { createdAtMs: clock.now(), updatedAtMs: clock.now() };
    writeTx(db, tx => {
      tx.insert(location).values([
        { id: "site", name: "Site", slug: "site", kind: "property", ...timestamps },
        { id: "house", name: "House", slug: "house", kind: "building", parentId: "site", ...timestamps },
        { id: "lower-level", name: "Lower floor", slug: "lower", kind: "floor", parentId: "house", ...timestamps },
        { id: "upper-level", name: "Upper floor", slug: "upper", kind: "floor", parentId: "house", ...timestamps },
      ]).run();
      tx.update(asset).set({ locationId: "lower-level" }).where(eq(asset.id, downstairs)).run();
      tx.update(asset).set({ locationId: "upper-level" }).where(eq(asset.id, upstairs)).run();
      tx.insert(system).values({ id: systemId, name: "Ventilation", kind: "ventilation", ...timestamps }).run();
    });
    async function schedule(unit: string, fileId: string, page: number | null, key: string, later = false) {
      const req = input(unit, fileId, page);
      return expectOk(await createPlan({ ...req, seed: { kind: later ? "ask_later" : "start_now" },
        sourceFile: { ...req.sourceFile, requestId: key } }));
    }
    const list = () => readSourceSchedules(db, { fileId: manual.id });
    expect(list()).toEqual([]);
    const p8 = await schedule(upstairs, manual.id, 8, "upper-page8", true);
    const p2 = await schedule(downstairs, manual.id, 2, "lower-page2");
    const whole = await schedule(downstairs, manual.id, null, "whole-manual");
    const otherEdition = await schedule(upstairs, other.id, 2, "other-manual");

    expect(list()).toMatchObject([
      { id: whole.planId, target: "Heat pump", context: expect.stringContaining("Lower floor"), page: null, paused: false, needsSetup: false },
      { id: p2.planId, title: "Replace the ventilation filters", target: "Heat pump", context: expect.stringContaining("Lower floor"), page: 2 },
      { id: p8.planId, target: "Heat pump", context: expect.stringContaining("Upper floor"), page: 8, paused: true, needsSetup: true },
    ]);
    expect(readSourceSchedules(db, { fileId: other.id }).map(p => p.id)).toEqual([otherEdition.planId]);
    writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, upstairs)).run());
    expect(list().find(p => p.id === p8.planId)).toMatchObject({ paused: true, needsSetup: false });
    writeTx(db, tx => tx.update(asset).set({ status: "installed" }).where(eq(asset.id, upstairs)).run());

    const invalidation = vi.mocked(revalidatePath);
    invalidation.mockClear();
    expectOk(await seedPlan({ planId: p8.planId, seed: { kind: "start_now" } }));
    expect(invalidation).toHaveBeenCalledWith(`/documents/${manual.id}`);
    expect(list().find(p => p.id === p8.planId)).toMatchObject({ paused: false, needsSetup: false, page: 8 });
    invalidation.mockClear();
    expectOk(await updatePlan({ planId: p2.planId,
      plan: planFields(downstairs, { title: "Check intake", target: `system:${systemId}`, status: "paused" }) }));
    expect(invalidation).toHaveBeenCalledWith(`/documents/${manual.id}`);
    expect(list().find(p => p.id === p2.planId)).toMatchObject({
      page: 2, title: "Check intake", target: "Ventilation", paused: true, needsSetup: false,
    });
    invalidation.mockClear();
    expectOk(await cancelPlanAction({ planId: whole.planId, reason: "Schedule ended" }));
    expect(invalidation).toHaveBeenCalledWith(`/documents/${manual.id}`);
    expect(list().map(p => p.id)).toEqual([p2.planId, p8.planId]);
  });

  it("accepts a whole photo, never assigns it a page, and rejects unavailable files, targets and nonrecurring schedules", async () => {
    const { db } = world.handle;
    const photo = file("photo", "image/jpeg");
    const old = file("old", "text/plain");
    const unit = makeAsset(world);
    const req = input(unit, photo.id, null);
    expect(readScheduleFileStart(db, photo.id, 1)).toBeNull();
    expect(readScheduleFileStart(db, old.id, null)).toBeNull();
    for (const [fileId, page, error] of [
      [photo.id, 1, "plan_file_page_unavailable"], [old.id, null, "plan_file_unavailable"],
      ["deleted", null, "plan_file_unavailable"], [photo.id, 0, "invalid_request"],
      [photo.id, 1.5, "invalid_request"], [photo.id, 10_001, "invalid_request"],
    ] as const) {
      expect(expectFail(await createPlan(input(unit, fileId, page))).error).toBe(error);
    }
    const once = planFields(unit, { scheduleFormKind: "one_off", rule: { v: 1, kind: "one_off" } });
    expect(expectFail(await createPlan({ ...req, plan: once })).error).toBe("plan_file_requires_recurrence");
    expect(expectFail(await createPlan({ ...req, plan: { ...req.plan, rule: { v: 1, kind: "condition" } } })).error).toBe("plan_file_requires_recurrence");
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
    const saved = expectOk(await createPlan({ ...req, seed: { kind: "ask_later" } }));
    expect(saved.firstOccurrenceId).toBeNull();
    expect(readPlanFileCitation(db, saved.planId)).toEqual({ fileId: photo.id, name: "Care guide", page: null });
    const plain = expectOk(await createPlan({ plan: req.plan, seed: req.seed }));
    expect(readPlanFileCitation(db, plain.planId)).toBeNull();
    writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, unit)).run());
    expect(expectFail(await createPlan({ ...req, sourceFile: { ...req.sourceFile, requestId: "new-draft" } })).error).toBe("equipment_unavailable");
  });

  it("bounds known PDF pages without using incomplete or stale local text indexes to reject a displayed page", async () => {
    const { db } = world.handle;
    const pdf = file();
    const req = input(makeAsset(world), pdf.id, 3);
    const row = { attachmentId: pdf.id, sha256: pdf.sha256, extractorVersion: EXTRACTOR_VERSION,
      status: "scan" as const, pagesJson: JSON.stringify([{ page: 1, text: "" }, { page: 2, text: "" }]), updatedAtMs: clock.now() };
    writeTx(db, tx => tx.insert(documentText).values(row).run());
    expect(readScheduleFileStart(db, pdf.id, 2)?.page).toBe(2);
    expect(readScheduleFileStart(db, pdf.id, 3)).toBeNull();
    expect(expectFail(await createPlan(req)).error).toBe("plan_file_page_unavailable");
    writeTx(db, tx => tx.update(documentText).set({ sha256: "stale" }).where(eq(documentText.attachmentId, pdf.id)).run());
    expect(readScheduleFileStart(db, pdf.id, 3)?.page).toBe(3);
    writeTx(db, tx => tx.update(documentText).set({ sha256: pdf.sha256, status: "truncated" }).where(eq(documentText.attachmentId, pdf.id)).run());
    const created = expectOk(await createPlan(req));
    writeTx(db, tx => tx.update(documentText).set({ status: "scan" }).where(eq(documentText.attachmentId, pdf.id)).run());
    // The committed citation and retry still identify the page that was selected; never substitute page 1.
    expect(readPlanFileCitation(db, created.planId)?.page).toBe(3);
    expect(expectOk(await createPlan(req))).toEqual(created);
  });

  it("confirms a lost response once, binds the payload and account, and rejects generic receipt replay", async () => {
    const { db } = world.handle;
    const req = input(makeAsset(world), file().id, 1);
    vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Synthetic reply failure after commit"); });
    expect(expectFail(await createPlan(req)).error).toBe("internal");
    const plan = db.select().from(maintenancePlan).get()!;
    const first = db.select().from(maintenanceOccurrence).get()!;
    expect(first.planId).toBe(plan.id);
    // A changed target/seed/filing must not turn the same draft into a second plan.
    for (const changed of [
      { ...req, plan: { ...req.plan, title: "Changed after the lost reply" } },
      { ...req, seed: { kind: "ask_later" } },
      { ...req, sourceFile: { ...req.sourceFile, page: 2 } },
    ]) {
      expect(expectFail(await createPlan(changed))).toMatchObject({ error: "plan_file_request_conflict", details: { planId: plan.id } });
    }
    const receipt = db.select().from(idempotencyKey).get()!;
    expect(expectFail(await createPlan({ plan: req.plan, seed: req.seed, idempotencyKey: receipt.key })).error).toBe("invalid_request");
    signIn(world.marja.id);
    expect(expectFail(await createPlan(req)).error).toBe("plan_file_account_changed");
    signIn(world.lucas.id);
    const ordinary = expectOk(await createPlan({ plan: req.plan, seed: req.seed, idempotencyKey: "ordinary-key" }));
    expect(expectFail(await createPlan({ ...req, idempotencyKey: "ordinary-key" })).error).toBe("invalid_request");
    expect(readPlanFileCitation(db, ordinary.planId)).toBeNull();
    clock.set(Date.parse("2026-09-12T09:00:00+03:00"));
    expect(runHousekeeping({ handle: world.handle, clock, checkpoint: false }).idempotencyDeleted).toBe(1);
    const confirmed = expectOk(await createPlan(req));
    expect(confirmed).toEqual({ planId: plan.id, firstOccurrenceId: first.id, firstDueDate: first.originalDueDate });
    expect(db.select().from(maintenancePlan).all()).toHaveLength(2);
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(2);
    expect(db.select().from(planFileCitation).all()).toHaveLength(1);
    expect(db.select().from(completion).all()).toHaveLength(0);
  });

  it("rolls back the plan, materials, first occurrence, citation and audit if receipt persistence fails", async () => {
    const { db, sqlite } = world.handle;
    const req = input(makeAsset(world), file().id, 1);
    const withMaterials = { ...req, plan: { ...req.plan, materials: [{ partId: makePart(world), qtyMilli: 1000, isRequired: true }] } };
    const priorAudit = db.select().from(auditLog).all();
    sqlite.exec("CREATE TEMP TRIGGER fail_plan_receipt BEFORE INSERT ON idempotency_key BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END");
    expect(expectFail(await createPlan(withMaterials)).error).toBe("internal");
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
    expect(db.select().from(planMaterial).all()).toHaveLength(0);
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(0);
    expect(db.select().from(planFileCitation).all()).toHaveLength(0);
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
    expect(db.select().from(auditLog).all()).toEqual(priorAudit);
    sqlite.exec("DROP TRIGGER fail_plan_receipt");
    expect(expectOk(await createPlan(withMaterials)).firstOccurrenceId).toBeTruthy();
    expect(db.select().from(planMaterial).all()).toHaveLength(1);
    expect(db.select().from(planFileCitation).all()).toHaveLength(1);
  });
});

describe("work for a whole system", () => {
  const systemId = "ventilation";
  const target = `system:${systemId}`;
  beforeEach(() => {
    writeTx(world.handle.db, tx => tx.insert(system).values({
      id: systemId, name: "Ventilation", kind: "ventilation", createdAtMs: clock.now(), updatedAtMs: clock.now(),
    }).run());
  });

  it("creates one task with one total supply quantity and refreshes Systems after a date change", async () => {
    const { db } = world.handle;
    const members = [makeAsset(world), makeAsset(world)];
    writeTx(db, tx => tx.insert(systemAsset).values(members.map(assetId => ({ systemId, assetId }))).run());
    const partId = makePart(world, { trackingMode: "measured", unit: "l" });
    const request = {
      plan: planFields("", {
        target, scheduleFormKind: "one_off", rule: { v: 1, kind: "one_off" },
        materials: [{ partId, qtyMilli: 2500, isRequired: true }],
      }),
      seed: { kind: "user_chosen", date: "2026-09-30" }, idempotencyKey: "whole-system-task",
    };
    const refresh = vi.mocked(revalidatePath).mockClear();
    const created = expectOk(await createPlan(request));
    expect(refresh).toHaveBeenCalledWith("/equipment/systems");
    expect(expectOk(await createPlan(request))).toEqual(created);
    const snapshot = { systemId, assetId: null, locationId: null };
    expect(db.select().from(maintenancePlan).all()).toMatchObject([{ id: created.planId, ...snapshot }]);
    expect(db.select().from(planMaterial).all()).toMatchObject([{ planId: created.planId, partId, qtyMilli: 2500 }]);
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([
      { id: created.firstOccurrenceId, ...snapshot, dueDate: "2026-09-30" },
    ]);
    refresh.mockClear();
    expectOk(await postponeTask({ occurrenceId: created.firstOccurrenceId, newDueDate: "2026-10-01" }));
    expect(refresh).toHaveBeenCalledWith("/equipment/systems");
    expect(db.select().from(completion).all()).toHaveLength(0);
    expect(db.select().from(stockTransaction).all()).toHaveLength(0);
  });

  it("refuses a parked system choice after decommissioning or deletion and permits an explicit new target", async () => {
    const { db } = world.handle;
    const unit = makeAsset(world);
    expect(listPlanTargets(db).map(option => option.value)).toContain(target);
    const request = { plan: planFields("", { target }), seed: { kind: "start_now" }, idempotencyKey: "parked-system" };
    writeTx(db, tx => tx.update(system).set({ status: "decommissioned" }).where(eq(system.id, systemId)).run());
    expect(listPlanTargets(db).map(option => option.value)).not.toContain(target);
    expect(expectFail(await createPlan(request)).error).toBe("plan_target_unavailable");
    writeTx(db, tx => tx.delete(system).where(eq(system.id, systemId)).run());
    expect(expectFail(await createPlan(request)).error).toBe("plan_target_unavailable");
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(0);
    expectOk(await createPlan({ ...request, plan: planFields(unit) }));
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ assetId: unit, systemId: null }]);
  });

  it("retains a deferred system schedule and rechecks its target before starting it", async () => {
    const { db } = world.handle;
    const { planId } = expectOk(await createPlan({ plan: planFields("", { target }), seed: { kind: "ask_later" } }));
    expect(loadPlanDetail(db, planId)).toMatchObject({ systemId, status: "paused", needsSetup: true });
    const start = { planId, expectedStart: { target, rule: SIX_MONTHS }, seed: { kind: "first_due_date", date: "2026-10-31" } };
    writeTx(db, tx => tx.update(system).set({ status: "decommissioned" }).where(eq(system.id, systemId)).run());
    expect(expectFail(await seedPlan(start)).error).toBe("plan_start_target_inactive");
    expect(loadPlanDetail(db, planId)).toMatchObject({ systemId, status: "paused", needsActiveTargetForSetup: true });
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(0);
    writeTx(db, tx => tx.update(system).set({ status: "active" }).where(eq(system.id, systemId)).run());
    expectOk(await seedPlan(start));
    expectOk(await updatePlan({ planId, expectedTarget: target, plan: planFields(makeAsset(world)) }));
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([{ systemId, assetId: null, dueDate: "2026-10-31" }]);
    expect(db.select().from(completion).all()).toHaveLength(0);
  });
});

describe("createPlan", () => {
  it("recovers Add work after a failed refresh, even after the equipment changed and housekeeping ran", async () => {
    const { db } = world.handle;
    const unit = makeAsset(world);
    const other = makeAsset(world);
    const partId = makePart(world);
    const amount = { partId, qtyMilli: 1000, isRequired: true };
    const plan = planFields(unit, {
      scheduleFormKind: "one_off", rule: { v: 1, kind: "one_off" }, materials: [amount],
    });
    const request = {
      workRequestId: "add-work-lost-reply", expectedAccountId: world.lucas.id, expectedEquipmentStatus: "installed",
      plan, seed: { kind: "user_chosen", date: "2026-09-30" }, expectedMaterialUnits: [{ partId, unit: "pcs" }],
    };
    vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Synthetic interruption after commit"); });
    expect(expectFail(await createPlan(request)).error).toBe("internal");
    const task = db.select().from(maintenanceOccurrence).get()!;
    const receipt = db.select().from(idempotencyKey).get()!;
    expect(receipt.userId).toBe(world.lucas.id);
    expect(expectFail(await createPlan({ plan, seed: request.seed, idempotencyKey: receipt.key })).error).toBe("invalid_request");
    signIn(world.marja.id);
    expect(expectFail(await createPlan(request)).error).toBe("plan_linked_account_changed");
    signIn(world.lucas.id);
    writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, unit)).run());
    clock.set(Date.parse("2026-09-12T09:00:00+03:00"));
    expect(runHousekeeping({ handle: world.handle, clock, checkpoint: false }).idempotencyDeleted).toBe(0);
    for (const change of [
      { plan: { ...plan, target: `asset:${other}` } },
      { plan: { ...plan, title: "Another job" } },
      { plan: { ...plan, materials: [{ ...amount, qtyMilli: 2000 }] } },
      { seed: { ...request.seed, date: "2026-10-01" } },
      { expectedEquipmentStatus: undefined },
      { expectedMaterialUnits: [{ partId, unit: "l" }] },
    ]) {
      expect(expectFail(await createPlan({ ...request, ...change }))).toMatchObject({
        error: "plan_work_request_conflict", details: { planId: task.planId, taskId: task.id },
      });
    }
    const refresh = vi.mocked(revalidatePath).mockClear();
    expect(expectOk(await createPlan(request))).toEqual({
      planId: task.planId, firstOccurrenceId: task.id, firstDueDate: "2026-09-30",
    });
    expect(refresh).toHaveBeenCalledWith(`/supplies/${partId}`);
    expect(refresh).toHaveBeenCalledWith("/supplies/shopping");
    expect(refresh).toHaveBeenCalledWith(`/equipment/${unit}`);
    expect(db.select().from(maintenancePlan).all()).toMatchObject([{ id: task.planId, assetId: unit }]);
    expect(db.select().from(maintenanceOccurrence).all()).toEqual([task]);
    expect(db.select().from(planMaterial).all()).toMatchObject([amount]);
    expect(db.select().from(planFileCitation).all()).toHaveLength(0);
    expect(db.select().from(completion).all()).toHaveLength(0);
    expect(db.select().from(stockTransaction).all()).toHaveLength(0);
  });

  it("confirms two submissions of one repeating draft and directs a different retry to its original plan", async () => {
    const unit = makeAsset(world);
    const request = {
      plan: planFields(unit), seed: { kind: "start_now" },
      expectedAccountId: world.lucas.id, workRequestId: "repeat-add-work",
    };
    const [first, retry] = await Promise.all([createPlan(request), createPlan(request)]);
    const saved = expectOk(first);
    expect(saved.firstOccurrenceId).toBeTruthy();
    expect(expectOk(retry)).toEqual(saved);
    expect(expectFail(await createPlan({
      ...request, plan: planFields(unit, { scheduleFormKind: "one_off", rule: { v: 1, kind: "one_off" } }),
      seed: { kind: "user_chosen", date: "2026-10-01" },
    }))).toMatchObject({ error: "plan_work_request_conflict", details: { planId: saved.planId, taskId: null } });
    expect(world.handle.db.select().from(maintenancePlan).all()).toHaveLength(1);
    expect(world.handle.db.select().from(maintenanceOccurrence).all()).toHaveLength(1);
  });

  it("requires a single account-bound work request and allows correction after a refused save", async () => {
    const { db } = world.handle;
    const request = {
      plan: planFields(makeAsset(world)), seed: { kind: "start_now" },
      expectedAccountId: world.lucas.id, workRequestId: "corrected-add-work",
    };
    for (const change of [
      { expectedAccountId: undefined }, { idempotencyKey: "legacy-key" },
      { sourceFile: { id: "guide", page: null, requestId: "file-key", expectedAccountId: world.lucas.id } },
    ]) {
      expect(expectFail(await createPlan({ ...request, ...change })).error).toBe("invalid_request");
    }
    signIn(world.marja.id);
    expect(expectFail(await createPlan(request)).error).toBe("plan_linked_account_changed");
    signIn(world.lucas.id);
    expect(expectFail(await createPlan({ ...request, plan: { ...request.plan, assignmentMode: "user" } })).error).toBe("assignee_required");
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
    const saved = expectOk(await createPlan(request));
    signIn(world.marja.id);
    const independent = expectOk(await createPlan({ ...request, expectedAccountId: world.marja.id }));
    expect(independent.planId).not.toBe(saved.planId);
  });

  it("creates a one-off task on its explicit due date", async () => {
    const assetId = makeAsset(world);
    const data = expectOk(await createPlan({
      plan: planFields(assetId, { scheduleFormKind: "one_off", rule: { v: 1, kind: "one_off" } }),
      seed: { kind: "user_chosen", date: "2026-09-30" },
    }));
    expect(data.firstOccurrenceId).toBeTruthy();
    expect(data.firstDueDate).toBe("2026-09-30");
    expect(world.handle.db.select().from(maintenanceOccurrence).all()).toHaveLength(1);
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);
  });

  it("writes a schedule anchor and generates the first task — and no completion", async () => {
    const assetId = makeAsset(world, { name: "Ventilation unit" });
    const data = expectOk(
      await createPlan({
        plan: planFields(assetId),
        seed: { kind: "baseline_exact", date: "2026-03-08" },
      }),
    );

    const plan = world.handle.db
      .select()
      .from(maintenancePlan)
      .where(eq(maintenancePlan.id, data.planId))
      .get();
    expect(plan?.scheduleKind).toBe("interval_from_completion");
    expect(plan?.scheduleAnchorDate).toBe("2026-03-08");
    expect(plan?.scheduleAnchorSource).toBe("baseline_exact");
    // The load-bearing assertion: a starting point is not a completion.
    expect(plan?.lastCompletionId).toBeNull();
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);

    expect(data.firstDueDate).toBe("2026-09-08");
    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, data.firstOccurrenceId!))
      .get();
    expect(occ?.assetId).toBe(assetId);
    expect(occ?.originalDueDate).toBe("2026-09-08");
  });

  it("keeps an approximate anchor approximate, and lets the first task be already overdue", async () => {
    const assetId = makeAsset(world);
    const data = expectOk(
      await createPlan({
        plan: planFields(assetId),
        seed: {
          kind: "baseline_approx",
          date: "2024-04-15",
          note: "Sometime in spring 2024",
        },
      }),
    );
    const plan = world.handle.db
      .select()
      .from(maintenancePlan)
      .where(eq(maintenancePlan.id, data.planId))
      .get();
    expect(plan?.scheduleAnchorSource).toBe("baseline_approx");
    expect(plan?.scheduleAnchorNote).toBe("Sometime in spring 2024");
    // 2024-10-15 is in the past, which is the truth and not a bug.
    expect(data.firstDueDate).toBe("2024-10-15");
    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, data.firstOccurrenceId!))
      .get();
    expect(occ?.generationNoteJson).toContain("approx");
  });

  it("pauses the plan and generates nothing for “ask me later”", async () => {
    const assetId = makeAsset(world);
    const data = expectOk(
      await createPlan({ plan: planFields(assetId), seed: { kind: "ask_later" } }),
    );
    expect(data.firstOccurrenceId).toBeNull();
    const plan = world.handle.db
      .select()
      .from(maintenancePlan)
      .where(eq(maintenancePlan.id, data.planId))
      .get();
    expect(plan?.status).toBe("paused");
    expect(plan?.scheduleAnchorSource).toBe("none");
    expect(plan?.scheduleAnchorDate).toBeNull();
    expect(world.handle.db.select().from(maintenanceOccurrence).all()).toHaveLength(0);
  });

  it("stores required materials, and refuses a part that does not exist", async () => {
    const assetId = makeAsset(world);
    const partId = makePart(world);
    const data = expectOk(
      await createPlan({
        plan: planFields(assetId, {
          materials: [{ partId, qtyMilli: 2000, isRequired: true }],
        }),
        seed: { kind: "start_now" },
      }),
    );
    const lines = world.handle.db
      .select()
      .from(planMaterial)
      .where(eq(planMaterial.planId, data.planId))
      .all();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.qtyMilli).toBe(2000);

    const failure = expectFail(
      await createPlan({
        plan: planFields(assetId, {
          materials: [{ partId: "no-such-part", qtyMilli: 1000, isRequired: true }],
        }),
        seed: { kind: "start_now" },
      }),
    );
    expect(failure.error).toBe("not_found");
  });

  it("checks quantities, units and availability before creating either kind of work", async () => {
    const { db } = world.handle;
    const assetId = makeAsset(world);
    const partId = makePart(world, { isKit: true });
    const line = { partId, qtyMilli: 1000, isRequired: true };
    const plan = planFields(assetId, { materials: [line] });
    const seed = { kind: "start_now" };
    expect(listMaterialOptions(db)).toMatchObject([{ value: partId, trackingMode: "discrete", unit: "pcs", isKit: true }]);
    for (const expected of [
      { partId, unit: "ml" }, { partId, unit: "pcs", isKit: false },
      { partId, unit: "pcs", trackingMode: "measured" },
    ]) {
      expect(expectFail(await createPlan({ plan, seed, expectedMaterialUnits: [expected] })).error)
        .toBe("plan_material_unit_changed");
    }
    const materials = [{ ...line, qtyMilli: 1250 }];
    expect(expectFail(await createPlan({ plan: { ...plan, materials }, seed })).error).toBe("qty_not_whole_unit");
    expect(expectFail(await createPlan({ plan: { ...plan, materials, scheduleFormKind: "one_off",
      rule: { v: 1, kind: "one_off" } }, seed: { kind: "user_chosen", date: "2026-09-10" } })).error)
      .toBe("qty_not_whole_unit");
    expect(expectFail(await createPlan({ plan: { ...plan, materials: [line, line] }, seed })).error).toBe("duplicate_material");
    writeTx(db, tx => tx.update(part).set({ archivedAtMs: clock.now() }).where(eq(part.id, partId)).run());
    expect(expectFail(await createPlan({ plan, seed })).error).toBe("plan_material_unit_changed");
    expect(db.select().from(maintenancePlan).all()).toEqual([]);
    expect(db.select().from(maintenanceOccurrence).all()).toEqual([]);
  });

  it("updates the open task quantity without dropping notes or overwriting another edit", async () => {
    const { db } = world.handle;
    const assetId = makeAsset(world);
    const partId = makePart(world, { name: "Rinse", unit: "l", trackingMode: "measured" });
    const row = { partId, qtyMilli: 625, isRequired: false };
    const noted = { ...row, notes: "Pour into the clean side" };
    const created = expectOk(await createPlan({
      plan: planFields(assetId, { materials: [noted] }), seed: { kind: "start_now" },
    }));
    const { planId } = created;
    const before = db.select().from(planMaterial).get()!;
    const request = {
      planId, expectedMaterials: [noted], expectedMaterialUnits: [{ partId, unit: "l", trackingMode: "measured" }],
      plan: planFields(assetId, { materials: [{ ...row, qtyMilli: 875 }] }),
      idempotencyKey: "material-amount-retry",
    };
    const refreshed = vi.mocked(revalidatePath).mockClear();
    const result = expectOk(await updatePlan(request));
    expect(expectOk(await updatePlan(request))).toEqual(result);
    expect(refreshed).toHaveBeenCalledWith(`/tasks/${created.firstOccurrenceId}`);
    expect(refreshed).toHaveBeenCalledWith("/supplies/shopping");
    expect(db.select().from(planMaterial).all()).toEqual([{ ...before, qtyMilli: 875 }]);
    expect(loadPlanDetail(db, planId)?.materials).toMatchObject([{
      partName: "Rinse", expectedQtyMilli: 875, notes: noted.notes, unit: "l", trackingMode: "measured", archived: false,
    }]);
    expect(loadTaskDetail(db, created.firstOccurrenceId!)?.materials).toMatchObject([{
      partId, expectedQtyMilli: 875, isRequired: false,
    }]);
    const conflicting = planFields(assetId, { title: "Discard this stale edit", materials: [] });
    for (const expectedMaterials of [[], [noted], [{ ...noted, qtyMilli: 875, notes: "Old note" }]]) {
      expect(expectFail(await updatePlan({ planId, expectedMaterials, plan: conflicting })).error).toBe("plan_materials_changed");
    }
    expect(loadPlanDetail(db, planId)?.title).not.toBe(conflicting.title);
    expect(db.select().from(planMaterial).all()).toEqual([{ ...before, qtyMilli: 875 }]);
    expect(db.select().from(stockTransaction).all()).toEqual([]);
  });

  it("keeps unchanged archived and fractional legacy rows, allowing correction or removal", async () => {
    const { db } = world.handle;
    const assetId = makeAsset(world);
    const archived = { partId: makePart(world), qtyMilli: 1000, isRequired: true };
    const legacy = { partId: makePart(world), qtyMilli: 875, isRequired: true };
    const planId = makePlan(world, { assetId, rule: SIX_MONTHS, materials: [archived, legacy], status: "paused" });
    writeTx(db, tx => tx.update(part).set({ archivedAtMs: clock.now() }).where(eq(part.id, archived.partId)).run());
    const before = db.select().from(planMaterial).all();
    const request = {
      planId, expectedMaterials: [legacy, archived], expectedMaterialUnits: [{ partId: archived.partId, unit: "pcs", archived: true }],
      plan: planFields(assetId, { status: "paused", description: "Check labels", materials: [archived, legacy] }),
    };
    expectOk(await updatePlan(request));
    expect(db.select().from(planMaterial).all()).toEqual(before);
    expect(loadPlanDetail(db, planId)?.materials.find(line => line.partId === archived.partId)?.archived).toBe(true);
    expect(expectFail(await updatePlan({ ...request, plan: { ...request.plan, materials: [{ ...archived, qtyMilli: 2000 }] } })).error)
      .toBe("plan_material_unit_changed");
    expect(expectFail(await updatePlan({ ...request, plan: { ...request.plan, materials: [{ ...legacy, qtyMilli: 900 }] } })).error)
      .toBe("qty_not_whole_unit");
    expectOk(await updatePlan({ ...request, plan: { ...request.plan, materials: [{ ...legacy, qtyMilli: 1000 }] } }));
    expect(db.select().from(planMaterial).all()).toMatchObject([{ ...legacy, qtyMilli: 1000 }]);
  });

  it("rejects an unparseable target", async () => {
    const failure = expectFail(
      await createPlan({
        plan: planFields("x", { target: "nonsense" }),
        seed: { kind: "start_now" },
      }),
    );
    expect(failure.error).toBe("invalid_target");
  });

  it("insists on an assignee when the plan is assigned to one person", async () => {
    const assetId = makeAsset(world);
    const failure = expectFail(
      await createPlan({
        plan: planFields(assetId, { assignmentMode: "user", assigneeUserId: null }),
        seed: { kind: "start_now" },
      }),
    );
    expect(failure.error).toBe("assignee_required");
  });
});

describe("seedPlan", () => {
  it("answers “ask me later” afterwards, unpausing the plan and generating the first task", async () => {
    const assetId = makeAsset(world);
    const created = expectOk(
      await createPlan({ plan: planFields(assetId), seed: { kind: "ask_later" } }),
    );

    const data = expectOk(
      await seedPlan({ planId: created.planId, seed: { kind: "user_chosen", date: "2026-09-01" } }),
    );
    expect(data.dueDate).toBe("2027-03-01");
    const plan = world.handle.db
      .select()
      .from(maintenancePlan)
      .where(eq(maintenancePlan.id, created.planId))
      .get();
    expect(plan?.status).toBe("active");
    expect(plan?.scheduleAnchorSource).toBe("user_chosen");
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);
  });
});

describe("updatePlan", () => {
  function edit(planId: string, original: ReturnType<typeof planFields>, changes: Record<string, unknown>) {
    const { target, materials, ...expectedFields } = original;
    return {
      planId, expectedTarget: target, expectedMaterials: materials, expectedFields,
      expectedAccountId: world.lucas.id, editRequestId: "edit-open-plan",
      plan: { ...original, ...changes },
    };
  }

  it("keeps a pause, schedule, instructions, assignment and provider when another tab edits the title", async () => {
    const { db } = world.handle;
    const unit = makeAsset(world);
    const original = planFields(unit);
    const { planId } = expectOk(await createPlan({ plan: original, seed: { kind: "start_now" } }));
    const open = db.select().from(maintenanceOccurrence).get()!;
    const { procedureId } = expectOk(await createProcedure({ title: "Test flow", writtenSteps: [{ title: "Inspect" }] }));
    const { providerId } = expectOk(await createProvider({ name: "Service company" }));
    const rule = { v: 1, kind: "fixed_yearly", month: 8, day: 1 };
    const peer = {
      status: "paused", procedureId, description: "New instructions", estimatedMinutes: 45,
      priority: "high", assignmentMode: "user", assigneeUserId: world.marja.id,
      requiresProfessional: true, defaultProviderId: providerId,
    };
    expectOk(await updatePlan({ planId, plan: { ...original, ...peer, scheduleFormKind: rule.kind, rule } }));
    expectOk(await updatePlan(edit(planId, original, { title: "Annual check" })));
    expect(db.select().from(maintenancePlan).get()).toMatchObject({
      ...peer, title: "Annual check", scheduleKind: "fixed_calendar", recurrenceJson: JSON.stringify(rule),
    });
    expect(db.select().from(maintenanceOccurrence).all()).toEqual([open]);
  });

  it("reports all conflicting answers and accepts a deliberate review without dropping independent changes", async () => {
    const { db } = world.handle;
    const original = planFields(makeAsset(world));
    const { planId } = expectOk(await createPlan({ plan: original, seed: { kind: "start_now" } }));
    const { providerId } = expectOk(await createProvider({ name: "Local maintenance" }));
    const { procedureId } = expectOk(await createProcedure({ title: "First guide" }));
    const other = expectOk(await createProcedure({ title: "Second guide" }));
    const peer = {
      title: "Their title", rule: { ...SIX_MONTHS, every: 3 }, procedureId,
      assignmentMode: "user", assigneeUserId: world.marja.id, requiresProfessional: true, status: "paused",
    };
    expectOk(await updatePlan({ planId, plan: { ...original, ...peer } }));
    const mine = {
      title: "My title", rule: { ...SIX_MONTHS, every: 9 }, procedureId: other.procedureId,
      assignmentMode: "user", assigneeUserId: world.lucas.id, defaultProviderId: providerId, priority: "high",
    };
    const request = edit(planId, original, mine);
    const before = db.select().from(maintenancePlan).get();
    expect(expectFail(await updatePlan(request))).toMatchObject({
      error: "plan_fields_changed", details: {
        fields: ["title", "procedureId", "schedule", "assignment", "professional"], current: peer,
      },
    });
    expect(db.select().from(maintenancePlan).get()).toEqual(before);
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
    // Review only the conflicting answers. The independent pause must stay in force.
    expectOk(await updatePlan({ ...request, expectedFields: { ...request.expectedFields, ...peer, status: "active" } }));
    expect(db.select().from(maintenancePlan).get()).toMatchObject({
      title: mine.title, priority: "high", procedureId: other.procedureId, status: "paused",
      assigneeUserId: world.lucas.id, defaultProviderId: providerId, requiresProfessional: false,
    });
    // Both people independently reaching the same answer is safe.
    expectOk(await updatePlan({ ...request, editRequestId: "another-editor" }));
  });

  it("does not mistake the form's sorted months or omitted default clamp for schedule changes", async () => {
    const { db } = world.handle;
    for (const [stored, displayed] of [
      [{ ...SIX_MONTHS, clamp: "end_of_month" }, SIX_MONTHS],
      [{ v: 1, kind: "fixed_monthly", months: [10, 4], dayOfMonth: "last" },
        { v: 1, kind: "fixed_monthly", months: [4, 10], dayOfMonth: "last" }],
    ] as const) {
      const original = planFields(makeAsset(world), { rule: stored, scheduleFormKind: stored.kind });
      const { planId } = expectOk(await createPlan({ plan: original, seed: { kind: "start_now" } }));
      const read = () => db.select().from(maintenancePlan).where(eq(maintenancePlan.id, planId)).get()!;
      const initial = read();
      const request = edit(planId, original, { rule: displayed, title: "Only a title" });
      expectOk(await updatePlan({ ...request, editRequestId: "unchanged-" + planId }));
      expect(read().recurrenceJson).toBe(initial.recurrenceJson);
      expectOk(await updatePlan({ planId, plan: { ...original, rule: { ...SIX_MONTHS, every: 4 }, scheduleFormKind: SIX_MONTHS.kind } }));
      expectOk(await updatePlan({ ...request, editRequestId: "newer-rule-" + planId }));
      expect(loadPlanDetail(db, planId)?.rule).toMatchObject({ every: 4 });
    }
  });

  it("keeps pinned instructions until the procedure changes, without rewriting the open task", async () => {
    const { db } = world.handle;
    const first = expectOk(await createProcedure({ title: "Previous method", writtenSteps: [{ title: "Inspect" }] }));
    const next = expectOk(await createProcedure({ title: "New method", writtenSteps: [{ title: "Measure" }] }));
    const original = planFields(makeAsset(world), { procedureId: first.procedureId });
    const { planId } = expectOk(await createPlan({ plan: original, seed: { kind: "start_now" } }));
    writeTx(db, tx => tx.update(maintenancePlan).set({ pinProcedureVersionId: first.versionId })
      .where(eq(maintenancePlan.id, planId)).run());
    expectOk(await updatePlan(edit(planId, original, { title: "Renamed" })));
    expect(db.select().from(maintenancePlan).get()?.pinProcedureVersionId).toBe(first.versionId);
    expectOk(await updatePlan({ ...edit(planId, original, { procedureId: next.procedureId }), editRequestId: "switch-guide" }));
    expect(db.select().from(maintenancePlan).get()).toMatchObject({
      title: "Renamed", procedureId: next.procedureId, pinProcedureVersionId: null,
    });
    expect(db.select().from(maintenanceOccurrence).get()?.procedureVersionId).toBe(first.versionId);
  });

  it("rejects a parked edit if a condition now owns the schedule", async () => {
    const { db } = world.handle;
    const original = planFields(makeAsset(world));
    const { planId } = expectOk(await createPlan({ plan: original, seed: { kind: "ask_later" } }));
    writeTx(db, tx => tx.update(maintenancePlan).set({
      scheduleKind: "condition", recurrenceJson: JSON.stringify({ v: 1, kind: "condition" }),
    }).where(eq(maintenancePlan.id, planId)).run());
    expect(expectFail(await updatePlan(edit(planId, original, { title: "Changed" }))).error).toBe("schedule_changed");
    expect(db.select().from(maintenancePlan).get()?.scheduleKind).toBe("condition");
    expect(db.select().from(maintenanceOccurrence).all()).toHaveLength(0);
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
  });

  it("confirms only the original plan edit after a lost reply and later changes", async () => {
    const { db } = world.handle;
    const original = planFields(makeAsset(world));
    const { planId, firstOccurrenceId } = expectOk(await createPlan({ plan: original, seed: { kind: "start_now" } }));
    const partId = makePart(world);
    const material = { partId, qtyMilli: 1000, isRequired: true };
    const request = edit(planId, original, { title: "First save", materials: [material] });
    vi.mocked(revalidatePath).mockImplementationOnce(() => { throw new Error("Interrupted after commit"); });
    expect(expectFail(await updatePlan(request)).error).toBe("internal");
    const receipt = db.select().from(idempotencyKey).get()!;
    expect(receipt.userId).toBe(world.lucas.id);
    expect(db.select().from(planMaterial).get()).toMatchObject(material);
    expectOk(await updatePlan({ planId, plan: { ...original, title: "Later save", status: "paused" } }));
    const before = db.select().from(maintenancePlan).get();
    const audit = db.select().from(auditLog).all();
    clock.set(Date.parse("2026-09-12T09:00:00+03:00"));
    expect(runHousekeeping({ handle: world.handle, clock, checkpoint: false }).idempotencyDeleted).toBe(0);
    signIn(world.marja.id);
    expect(expectFail(await updatePlan(request)).error).toBe("plan_material_account_changed");
    signIn(world.lucas.id);
    for (const change of [
      { planId: "different-plan" }, { plan: { ...request.plan, title: "Unsaved change" } },
      { expectedFields: { ...request.expectedFields, status: "paused" } },
      { expectedMaterials: [material] }, { targetReviewed: true },
    ]) {
      expect(expectFail(await updatePlan({ ...request, ...change }))).toMatchObject({
        error: "plan_edit_request_conflict", details: { planId },
      });
    }
    const refreshed = vi.mocked(revalidatePath).mockClear();
    expect(expectOk(await updatePlan(request))).toEqual({ planId });
    expect(refreshed).toHaveBeenCalledWith(`/tasks/${firstOccurrenceId}`);
    expect(refreshed).toHaveBeenCalledWith(`/supplies/${partId}`);
    expect(db.select().from(auditLog).all()).toEqual(audit);
    expect(db.select().from(maintenancePlan).get()).toEqual(before);
    expect(db.select().from(planMaterial).all()).toHaveLength(0);
    expect(db.select().from(stockTransaction).all()).toHaveLength(0);
    expect(db.select().from(completion).all()).toHaveLength(0);
  });

  it("binds the edit to one account and baseline, retaining target, supply and assignee checks", async () => {
    const { db } = world.handle;
    const unit = makeAsset(world);
    const original = planFields(unit);
    const { planId } = expectOk(await createPlan({ plan: original, seed: { kind: "start_now" } }));
    const request = edit(planId, original, { description: "Keep for next time" });
    for (const change of [
      { expectedAccountId: undefined }, { expectedFields: undefined }, { idempotencyKey: "legacy-edit" },
      { plan: { ...request.plan, scheduleFormKind: "one_off" } },
    ]) {
      expect(expectFail(await updatePlan({ ...request, ...change })).error).toBe("invalid_request");
    }
    expect(expectFail(await updatePlan(edit(planId, original, { assignmentMode: "user", assigneeUserId: "missing" }))).error)
      .toBe("inactive_assignee");
    expect(expectFail(await updatePlan(edit(planId, original, { target: "asset:missing" }))).error)
      .toBe("plan_target_unavailable");
    const material = { partId: makePart(world), qtyMilli: 1000, isRequired: true };
    expectOk(await updatePlan({ planId, plan: { ...original, materials: [material] } }));
    expect(expectFail(await updatePlan(request)).error).toBe("plan_materials_changed");
    expect(db.select().from(maintenancePlan).get()?.description).toBeNull();
    expect(db.select().from(idempotencyKey).all()).toHaveLength(0);
    writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, unit)).run());
    expectOk(await updatePlan({ ...request, expectedMaterials: [material], plan: { ...request.plan, materials: [material] } }));
    expect(db.select().from(maintenancePlan).get()).toMatchObject({ assetId: unit, description: "Keep for next time" });
  });

  it("preserves a replacement as the plan target when a parked edit only changes notes", async () => {
    const original = makeAsset(world);
    const fields = planFields(original);
    const { planId, firstOccurrenceId } = expectOk(await createPlan({ plan: fields, seed: { kind: "start_now" } }));
    const replacement = writeTx(world.handle.db, tx => replaceAsset(tx, world.ctx, {
      oldAssetId: original, newAsset: { name: "Replacement unit" }, replacedOn: "2026-09-08", reason: "end_of_life",
    }));
    expectOk(await updatePlan({
      planId, expectedTarget: fields.target, plan: { ...fields, description: "Use a clean brush" },
    }));
    expect(world.handle.db.select().from(maintenancePlan).where(eq(maintenancePlan.id, planId)).get()).toMatchObject({
      assetId: replacement.newAsset.id, description: "Use a clean brush",
    });
    expect(world.handle.db.select().from(maintenanceOccurrence).where(eq(maintenanceOccurrence.id, firstOccurrenceId!)).get()?.assetId).toBe(original);
  });

  it("reviews concurrent retargets and lets an editor keep or deliberately change the latest target", async () => {
    const original = makeAsset(world);
    const second = makeAsset(world, { name: "Second pump" });
    const third = makeAsset(world, { name: "Third pump" });
    const fourth = makeAsset(world, { name: "Fourth pump" });
    const { planId } = expectOk(await createPlan({ plan: planFields(original), seed: { kind: "start_now" } }));
    const save = (expected: string, selected: string, description: string, targetReviewed = false) => updatePlan({
      planId, expectedTarget: `asset:${expected}`, targetReviewed, plan: planFields(selected, { description }),
    });
    const stored = () => world.handle.db.select().from(maintenancePlan).where(eq(maintenancePlan.id, planId)).get();
    expectOk(await save(original, second, "New target"));
    expect(expectFail(await save(original, third, "Parked note"))).toMatchObject({
      error: "plan_target_changed", details: { currentTarget: `asset:${second}`, currentLabel: "Second pump", unavailableTarget: null },
    });
    expect(stored()).toMatchObject({ assetId: second, description: "New target" });
    expectOk(await save(second, fourth, "Second move"));
    // Both explicit review choices must compare against the target the member just saw.
    for (const reviewed of [second, third, fourth]) {
      expect(expectFail(await save(second, reviewed, "Reviewed note", true))).toMatchObject({
        error: "plan_target_changed", details: { currentLabel: "Fourth pump" },
      });
    }
    expect(stored()).toMatchObject({ assetId: fourth, description: "Second move" });
    expectOk(await save(fourth, second, "Kept second after review", true));
    expect(stored()).toMatchObject({ assetId: second, description: "Kept second after review" });
    expectOk(await save(second, third, "Parked note"));
    expectOk(await save(second, third, "Parked note"));
    expect(stored()).toMatchObject({ assetId: third, description: "Parked note" });
  });

  it("refuses newly chosen retired, missing and non-household targets without applying the other fields", async () => {
    const original = makeAsset(world, { name: "Current pump" });
    const retired = makeAsset(world);
    const { planId } = expectOk(await createPlan({ plan: planFields(original), seed: { kind: "start_now" } }));
    writeTx(world.handle.db, tx => {
      tx.update(asset).set({ status: "retired" }).where(eq(asset.id, retired)).run();
      tx.insert(location).values({ id: "site", slug: "property", name: "Site", kind: "property", createdAtMs: world.clock.now(), updatedAtMs: world.clock.now() }).run();
      tx.insert(location).values({ id: "home", slug: "home", name: "Home", kind: "property", createdAtMs: world.clock.now(), updatedAtMs: world.clock.now() }).run();
    });
    for (const target of [`asset:${retired}`, "system:absent", "location:home"]) {
      expect(expectFail(await updatePlan({ planId, expectedTarget: `asset:${original}`, plan: planFields(original, { target, description: "Unsaved" }) }))).toMatchObject({
        error: "plan_target_unavailable", details: { currentLabel: "Current pump", unavailableTarget: target },
      });
    }
    expect(world.handle.db.select().from(maintenancePlan).where(eq(maintenancePlan.id, planId)).get()).toMatchObject({ assetId: original, description: null });
  });

  it("changes the plan without rewriting the task already open", async () => {
    const assetId = makeAsset(world);
    const created = expectOk(
      await createPlan({
        plan: planFields(assetId),
        seed: { kind: "baseline_exact", date: "2026-03-08" },
      }),
    );
    const openBefore = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, created.firstOccurrenceId!))
      .get();

    expectOk(
      await updatePlan({
        planId: created.planId,
        plan: planFields(assetId, {
          title: "Replace the ventilation filters (both sides)",
          rule: { v: 1, kind: "interval_from_completion", every: 12, unit: "month" },
          priority: "high",
        }),
      }),
    );

    const plan = world.handle.db
      .select()
      .from(maintenancePlan)
      .where(eq(maintenancePlan.id, created.planId))
      .get();
    expect(plan?.title).toBe("Replace the ventilation filters (both sides)");
    expect(plan?.recurrenceJson).toContain('"every":12');

    const openAfter = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, created.firstOccurrenceId!))
      .get();
    // The open occurrence is a snapshot: it keeps its title, due date and priority.
    expect(openAfter?.title).toBe(openBefore?.title);
    expect(openAfter?.dueDate).toBe(openBefore?.dueDate);
    expect(openAfter?.priority).toBe(openBefore?.priority);
  });

  it("refuses to edit a cancelled plan", async () => {
    const assetId = makeAsset(world);
    const created = expectOk(
      await createPlan({ plan: planFields(assetId), seed: { kind: "start_now" } }),
    );
    expectOk(await cancelPlanAction({ planId: created.planId, reason: "unit removed" }));
    const failure = expectFail(
      await updatePlan({ planId: created.planId, plan: planFields(assetId) }),
    );
    expect(failure.error).toBe("plan_cancelled");
  });
});

describe("cancelPlanAction", () => {
  it("closes the plan and its open task and keeps the recorded history", async () => {
    const assetId = makeAsset(world);
    const created = expectOk(
      await createPlan({
        plan: planFields(assetId),
        seed: { kind: "baseline_exact", date: "2026-03-08" },
      }),
    );
    expectOk(await cancelPlanAction({ planId: created.planId, reason: "the unit was removed" }));

    const plan = world.handle.db
      .select()
      .from(maintenancePlan)
      .where(eq(maintenancePlan.id, created.planId))
      .get();
    expect(plan?.status).toBe("cancelled");
    expect(plan?.cancelReason).toBe("the unit was removed");

    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, created.firstOccurrenceId!))
      .get();
    expect(occ?.status).toBe("cancelled");
    expect(occ?.closeReason).toBe("plan_cancelled");

    expect(expectFail(await cancelPlanAction({ planId: created.planId })).error).toBe(
      "plan_already_cancelled",
    );
  });
});

describe("previewSchedule", () => {
  it("computes the next dates in the household time zone", async () => {
    const data = expectOk(
      await previewSchedule({
        rule: { v: 1, kind: "fixed_monthly", months: [4, 10], dayOfMonth: 1 },
        anchorDate: "2026-04-01",
        count: 3,
      }),
    );
    expect(data.today).toBe("2026-09-08");
    expect(data.tz).toBe("Europe/Helsinki");
    expect(data.entries.map((entry) => entry.dueDate)).toEqual([
      "2026-10-01",
      "2027-04-01",
      "2027-10-01",
    ]);
  });

  it("rejects a rule the domain would refuse, rather than previewing nonsense", async () => {
    const failure = expectFail(
      await previewSchedule({
        rule: { v: 1, kind: "fixed_yearly", month: 2, day: 29 } as never,
        anchorDate: null,
      }),
    );
    expect(failure.error).toBe("invalid_request");
  });
});

describe("procedure authoring", () => {
  const content = {
    title: "Replace the ventilation filters",
    summary: "Two filters, twice a year.",
    defaultEffortMinutes: 30,
    prerequisites: "Switch the unit off at the isolator.",
    safetyNotes: "The fan keeps spinning for about a minute.",
    steps: [
      {
        title: "Open the access panel",
        bodyMd: "Two clips at the top; the panel hinges downwards.",
        expectedMinutes: 5,
        isOptional: false,
        warning: null,
        checklist: [
          { text: "Panel seal is intact", requiresValue: null, unit: null },
          { text: "Pressure reading before", requiresValue: "number" as const, unit: "Pa" },
        ],
      },
      {
        title: "Swap both filters",
        bodyMd: null,
        expectedMinutes: 10,
        isOptional: false,
        warning: "Note the airflow arrow on the frame.",
        checklist: [],
      },
    ],
    looseChecklist: [{ text: "Unit restarted and quiet", requiresValue: null, unit: null }],
    tools: [{ name: "Torx T20 screwdriver", isRequired: true, notes: null }],
    materials: [],
    references: [
      {
        kind: "manual" as const,
        label: "Service manual",
        url: null,
        manualName: "Vallox 096 MV",
        pageFrom: 14,
        pageTo: 16,
        attachmentId: null,
      },
    ],
    equipmentNotes: [
      { assetId: null, assetModelName: "096 MV (2019)", note: "The filter clip is reversed." },
    ],
  };

  it("rejects new links to missing, retired or replaced units before changing a procedure", async () => {
    const { db } = world.handle;
    const retired = makeAsset(world);
    const replaced = makeAsset(world);
    const active = makeAsset(world);
    const { procedureId, versionId } = expectOk(await createProcedure({ title: "Original" }));
    writeTx(db, tx => {
      tx.update(asset).set({ status: "retired" }).where(eq(asset.id, retired)).run();
      tx.update(asset).set({ replacedByAssetId: active }).where(eq(asset.id, replaced)).run();
    });
    const request = (assetId: string | null, assetModelName: string) => ({
      procedureId, expectedVersionId: versionId,
      content: { ...content, equipmentNotes: [{ assetId, assetModelName, note: "Check the seal." }] },
    });
    for (const id of ["missing-unit", retired, replaced]) {
      const input = request(id, "Model A");
      expect(expectFail(await saveProcedureDraft(input)).error).toBe("procedure_equipment_unavailable");
      expect(expectFail(await saveProcedure(input)).error).toBe("procedure_equipment_unavailable");
    }
    expect(expectFail(await saveProcedure(request(null, "   "))).error).toBe("equipment_note_target");
    expect(loadProcedureDetail(db, procedureId)).toMatchObject({
      title: "Original", currentVersionId: null, editor: { version: { steps: [], equipmentNotes: [] } },
    });
    expectOk(await saveProcedure(request(active, "  ")));
    expect(loadProcedureDetail(db, procedureId)?.shown?.equipmentNotes).toMatchObject([
      { assetId: active, assetModelName: null, note: "Check the seal." },
    ]);
  });

  it("keeps historical equipment links across drafts and forks without adding more or rewriting prior notes", async () => {
    const { db } = world.handle;
    const assetId = makeAsset(world, { name: "Original unit" });
    const { procedureId, versionId } = expectOk(await createProcedure({ title: content.title }));
    const note = { assetId, assetModelName: "Model B", note: "Check the clip." };
    const current = { ...content, equipmentNotes: [note] };
    writeTx(db, tx => tx.update(asset).set({ status: "planned" }).where(eq(asset.id, assetId)).run());
    expectOk(await saveProcedureDraft({ procedureId, content: current }));
    writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, assetId)).run());
    const opened = { procedureId, expectedVersionId: versionId, content: current };
    expectOk(await saveProcedure(opened));
    const duplicate = { ...current, equipmentNotes: [note, { ...note, note: "Extra link" }] };
    expect(expectFail(await saveProcedure({ ...opened, content: duplicate })).error).toBe("procedure_equipment_unavailable");
    expect(loadProcedureDetail(db, procedureId)?.versions).toHaveLength(1);
    const edited = { ...note, note: "Check both clips." };
    const next = expectOk(await saveProcedure({ ...opened, content: { ...current, equipmentNotes: [edited] } }));
    expect(loadProcedureDetail(db, procedureId)?.editor?.version.equipmentNotes).toMatchObject([
      { ...edited, assetName: "Original unit" },
    ]);
    const removed = expectOk(await saveProcedure({ procedureId, expectedVersionId: next.versionId, content }));
    expect(expectFail(await saveProcedure({ ...opened, expectedVersionId: removed.versionId })).error)
      .toBe("procedure_equipment_unavailable");
    expect(loadProcedureDetail(db, procedureId, versionId)?.shown?.equipmentNotes).toMatchObject([note]);
    expect(loadProcedureDetail(db, procedureId, next.versionId)?.shown?.equipmentNotes).toMatchObject([edited]);
    expect(loadProcedureDetail(db, procedureId)?.shown?.equipmentNotes).toMatchObject(content.equipmentNotes);
  });

  it("reads a full plan and procedure supply list in one query each, excluding future deliveries", async () => {
    const { db, sqlite } = world.handle;
    const materials = Array.from({ length: 40 }, () => ({ partId: makePart(world), qtyMilli: 1000, isRequired: true }));
    const stocked = materials[0]!.partId;
    addStock(world, stocked, 2000);
    addStock(world, stocked, 3000);
    writeTx(db, tx => tx.insert(stockTransaction).values({
      id: "arriving", partId: stocked, qtyMilli: 4000, kind: "initial_count", reason: "initial_seed",
      occurredLocalDate: "2026-09-10", occurredAtMs: Date.parse("2026-09-10T12:00:00+03:00"), createdAtMs: clock.now(),
    }).run());
    const planId = makePlan(world, { rule: SIX_MONTHS, materials });
    const { procedureId, versionId } = expectOk(await createProcedure({ title: "Many materials" }));
    expectOk(await saveProcedure({ procedureId, expectedVersionId: versionId, content: { ...content, materials } }));
    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      for (const lines of [loadPlanMaterials(db, planId, "2026-09-08"), loadProcedureMaterials(db, versionId, "2026-09-08")]) {
        expect(lines).toHaveLength(40);
        expect(lines.find(line => line.partId === stocked)?.availableMilli).toBe(5000);
        expect(lines.filter(line => line.availableMilli === 0)).toHaveLength(39);
      }
      expect(prepare.mock.calls.filter(([sql]) => /^select/i.test(sql))).toHaveLength(2);
      expect(loadPlanMaterials(db, planId, "2026-09-10").find(line => line.partId === stocked)?.availableMilli).toBe(9000);
    } finally {
      prepare.mockRestore();
    }
  });

  it("checks procedure amounts and the draft snapshot before publishing without changing existing tasks", async () => {
    const { db } = world.handle;
    const partId = makePart(world, { name: "Replacement pack", isKit: true });
    const row = { partId, qtyMilli: 2000, isRequired: true, notes: "Use both packs" };
    const { procedureId, versionId } = expectOk(await createProcedure({ title: "Test procedure" }));
    const expectedMaterialUnits = [{ partId, unit: "pcs", isKit: true, trackingMode: "discrete" }];
    const request = {
      procedureId, expectedVersionId: versionId, expectedAccountId: world.lucas.id, expectedMaterialUnits,
      expectedMaterials: [], content: { ...content, materials: [row] },
    };
    const fraction = { ...content, materials: [{ ...row, qtyMilli: 1500 }] };
    expect(expectFail(await saveProcedureDraft({ ...request, content: fraction })).error).toBe("qty_not_whole_unit");
    expect(expectFail(await saveProcedure({ ...request, content: fraction })).error).toBe("qty_not_whole_unit");
    expect(expectFail(await saveProcedure({ ...request, expectedAccountId: world.marja.id })).error).toBe("plan_material_account_changed");
    expect(expectFail(await saveProcedure({ ...request, expectedMaterialUnits: [{ partId, unit: "l" }] })).error)
      .toBe("plan_material_unit_changed");
    expect(loadProcedureDetail(db, procedureId)?.currentVersionId).toBeNull();
    expectOk(await saveProcedureDraft(request));
    expect(expectFail(await saveProcedure(request)).error).toBe("plan_materials_changed");
    const reviewed = { ...request, expectedMaterials: [row], idempotencyKey: "supply-in-procedure" };
    const first = expectOk(await saveProcedure(reviewed));
    expect(expectOk(await saveProcedure(reviewed))).toEqual(first);
    const task = makeOccurrence(world, { procedureVersionId: first.versionId, dueDate: "2026-09-10" });
    const changed = { partId, qtyMilli: 4000, isRequired: false };
    const second = expectOk(await saveProcedure({
      ...request, expectedVersionId: first.versionId, expectedMaterials: [row],
      content: { ...content, materials: [changed] },
    }));
    expect(second.versionId).not.toBe(first.versionId);
    expect(loadProcedureDetail(db, procedureId)?.editor?.materials).toMatchObject([{
      partId, expectedQtyMilli: 4000, isRequired: false, notes: row.notes, archived: false, isKit: true,
    }]);
    expect(loadProcedureDetail(db, procedureId, first.versionId)?.shownMaterials).toMatchObject([{
      partId, expectedQtyMilli: 2000, isRequired: true, notes: row.notes,
    }]);
    expect(loadTaskDetail(db, task)?.materials).toMatchObject([{ partId, expectedQtyMilli: 2000, isRequired: true }]);
    expect(db.select().from(stockTransaction).all()).toEqual([]);
  });

  it("allows unchanged archived procedure rows on a fork and leaves earlier versions intact on removal", async () => {
    const { db } = world.handle;
    const partId = makePart(world, { unit: "l", trackingMode: "measured" });
    const row = { partId, qtyMilli: 625, isRequired: false, notes: "Optional rinse" };
    const { procedureId, versionId } = expectOk(await createProcedure({ title: "Rinse" }));
    const request = { procedureId, expectedVersionId: versionId, content: { ...content, materials: [row] } };
    const first = expectOk(await saveProcedure(request));
    writeTx(db, tx => tx.update(part).set({ archivedAtMs: clock.now() }).where(eq(part.id, partId)).run());
    const opened = { ...request, expectedVersionId: first.versionId, expectedMaterials: [row] };
    expect(expectFail(await saveProcedure({
      ...opened, content: { ...content, materials: [{ ...row, isRequired: true }] },
    })).error).toBe("plan_material_unit_changed");
    const second = expectOk(await saveProcedure({
      ...opened, content: { ...request.content, safetyNotes: "Updated" },
    }));
    expect(second.version).toBe(2);
    expect(loadProcedureDetail(db, procedureId)?.editor?.materials).toMatchObject([{
      partId, archived: true, notes: row.notes, expectedQtyMilli: 625, unit: "l",
    }]);
    expectOk(await saveProcedure({ procedureId, expectedVersionId: second.versionId, expectedMaterials: [row], content }));
    expect(loadProcedureDetail(db, procedureId)?.shownMaterials).toEqual([]);
    expect(loadProcedureDetail(db, procedureId, second.versionId)?.shownMaterials).toMatchObject([{ partId, archived: true }]);
  });

  it("starts work only with the selected procedure's reviewed, current, unarchived instructions", async () => {
    const { db } = world.handle;
    const assetId = makeAsset(world);
    const opened = expectOk(await createProcedure({ title: "Synthetic inspection" }));
    const other = expectOk(await createProcedure({ title: "Different synthetic inspection" }));
    const start = (expectedProcedureVersionId: string, procedureId = opened.procedureId) =>
      createPlan({
        plan: planFields(assetId, { procedureId, scheduleFormKind: "one_off", rule: { v: 1, kind: "one_off" } }),
        seed: { kind: "user_chosen", date: "2026-09-10" }, expectedProcedureVersionId,
      });
    expect(expectFail(await start(opened.versionId)).error).toBe("task_instructions_changed");
    const first = expectOk(await saveProcedure({
      procedureId: opened.procedureId, expectedVersionId: opened.versionId, content,
    }));
    expect(expectFail(await start(first.versionId, other.procedureId)).error).toBe("task_instructions_changed");
    const second = expectOk(await saveProcedure({
      procedureId: opened.procedureId, expectedVersionId: first.versionId, content: { ...content, safetyNotes: "Review before work." },
    }));
    expect(expectFail(await start(first.versionId))).toMatchObject({
      error: "task_instructions_changed", details: { expected: first.versionId, current: { id: second.versionId, version: 2 } },
    });
    expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
    const { firstOccurrenceId } = expectOk(await start(second.versionId));
    writeTx(db, tx => tx.update(procedure).set({ archivedAtMs: clock.now() }).where(eq(procedure.id, opened.procedureId)).run());
    expect(expectFail(await start(second.versionId))).toMatchObject({
      error: "task_instructions_changed", details: { expected: second.versionId, current: null },
    });
    expect(db.select().from(maintenancePlan).all()).toHaveLength(1);
    expect(db.select().from(maintenanceOccurrence).all()).toMatchObject([
      { id: firstOccurrenceId, procedureVersionId: second.versionId, assetId },
    ]);
    expect(db.select().from(completion).all()).toHaveLength(0);
  });

  it("files instructions on their original equipment across publication, replacement and archive", async () => {
    const { db } = world.handle;
    const original = makeAsset(world, { name: "Original unit" });
    const options = { today: "2026-09-08", nowMs: clock.now(), batteryThresholdPct: 20, batteryStaleHours: 24 };
    const instructions = (id: string) => readAssetDetail(db, id, options)?.instructions;
    const title = "Clean the strainer";
    const created = expectOk(await createProcedure({ title, sourceAssetId: original }));
    expectOk(await createProcedure({ title: "General instructions" }));
    expect(instructions(original)).toEqual([{ id: created.procedureId, title, publishedVersion: null }]);
    expect(loadProcedureDetail(db, created.procedureId)?.sourceEquipment).toEqual({ id: original, name: "Original unit" });
    expect(assetDeletionBlockers(db, [original]).get(original)).toBe("Has instructions written for this equipment");
    const written = { ...content, title, equipmentNotes: [], references: [] };
    expectOk(await saveProcedure({ procedureId: created.procedureId, expectedVersionId: created.versionId, content: written }));
    const { newAsset } = writeTx(db, tx => replaceAsset(tx, world.ctx, {
      oldAssetId: original, newAsset: { name: "Replacement unit" }, replacedOn: "2026-09-08", reason: "failure",
    }));
    expect(instructions(original)).toEqual([{ id: created.procedureId, title, publishedVersion: 1 }]);
    expect(instructions(newAsset.id)).toEqual([]);
    expect(expectFail(await createProcedure({ title: "Obsolete", sourceAssetId: original })).error)
      .toBe("procedure_equipment_unavailable");
    expect(expectFail(await createProcedure({ title: "Unknown", sourceAssetId: "missing" })).error)
      .toBe("procedure_equipment_unavailable");
    expect(db.select().from(procedure).all()).toHaveLength(2);
    expect(db.select().from(procedureEquipmentNote).all()).toEqual([]);
    expect(db.select().from(procedureReference).all()).toEqual([]);
    expect(db.select().from(maintenancePlan).all()).toEqual([]);
    expect(db.select().from(maintenanceOccurrence).all()).toEqual([]);
    expect(db.select().from(completion).all()).toEqual([]);
    writeTx(db, tx => tx.update(procedure).set({ archivedAtMs: clock.now() }).where(eq(procedure.id, created.procedureId)).run());
    expect(instructions(original)).toEqual([]);
    expect(loadProcedureDetail(db, created.procedureId)?.sourceEquipment?.id).toBe(original);
  });

  it("finds linked recurring schedules without an occurrence and preserves the actual target and setup state", async () => {
    const { db } = world.handle;
    const firstUnit = makeAsset(world, { name: "Original unit" });
    const secondUnit = makeAsset(world, { name: "Other unit" });
    const { procedureId, versionId } = expectOk(await createProcedure({ title: "Shared valve care", sourceAssetId: firstUnit }));
    expectOk(await saveProcedure({ procedureId, expectedVersionId: versionId, content }));
    const original = expectOk(await createPlan({
      plan: planFields(firstUnit, { procedureId, title: "Z valve check" }), seed: { kind: "ask_later" },
    }));
    const elsewhere = makePlan(world, { title: "A valve check", assetId: secondUnit, procedureId, rule: SIX_MONTHS,
      anchorDate: "2026-09-01", status: "paused" });
    for (const kind of ["one_off", "condition"] as const) {
      makePlan(world, { assetId: firstUnit, procedureId, rule: { v: 1, kind } });
    }
    const detail = () => loadProcedureDetail(db, procedureId)!;
    expect(detail().openTasks).toEqual([]);
    expect(detail().schedules).toEqual([
      { id: original.planId, title: "Z valve check", target: "Original unit", context: null, recurrence: "Every 6 months after completion", paused: true, needsSetup: true },
      { id: elsewhere, title: "A valve check", target: "Other unit", context: null, recurrence: "Every 6 months after completion", paused: true, needsSetup: false },
    ]);
    expect(loadProcedureDetail(db, procedureId, versionId)?.schedules).toEqual([]);
    expectOk(await seedPlan({ planId: original.planId, seed: { kind: "start_now" } }));
    expect(detail().schedules[0]).toMatchObject({ id: original.planId, paused: false, needsSetup: false });
    expect(detail().openTasks).toHaveLength(1);
    expectOk(await updatePlan({ planId: original.planId, plan: planFields(secondUnit, { procedureId }) }));
    expect(detail().schedules.find(plan => plan.id === original.planId)?.target).toBe("Other unit");
    expectOk(await cancelPlanAction({ planId: original.planId, reason: "Schedule ended" }));
    expect(detail().schedules.map(plan => plan.id)).toEqual([elsewhere]);
    const otherInstructions = expectOk(await createProcedure({ title: "Different instructions" }));
    expectOk(await saveProcedure({ procedureId: otherInstructions.procedureId, expectedVersionId: otherInstructions.versionId, content }));
    expectOk(await updatePlan({
      planId: elsewhere, plan: planFields(secondUnit, { procedureId: otherInstructions.procedureId, status: "paused" }),
    }));
    expect(detail().schedules).toEqual([]);
    expect(loadProcedureDetail(db, otherInstructions.procedureId)?.schedules.map(plan => plan.id)).toEqual([elsewhere]);
    writeTx(db, tx => tx.update(procedure).set({ archivedAtMs: clock.now() }).where(eq(procedure.id, otherInstructions.procedureId)).run());
    expect(loadProcedureDetail(db, otherInstructions.procedureId)?.schedules).toEqual([]);
  });

  it("creates a draft, saves it, publishes it, and forks a fresh draft on the next edit", async () => {
    const created = expectOk(await createProcedure({ title: "Replace the ventilation filters" }));

    const read = (versionId?: string) => loadProcedureDetail(world.handle.db, created.procedureId, versionId);
    expect(read()).toMatchObject({
      shown: null,
      editor: { version: { versionId: created.versionId } },
    });
    expect(read(created.versionId)).toMatchObject({ shown: null, editor: null });

    // A brand-new procedure has one draft and nothing published.
    let versions = world.handle.db
      .select()
      .from(procedureVersion)
      .where(eq(procedureVersion.procedureId, created.procedureId))
      .all();
    expect(versions).toHaveLength(1);
    expect(versions[0]?.status).toBe("draft");
    expect(
      world.handle.db.select().from(procedure).where(eq(procedure.id, created.procedureId)).get()
        ?.currentVersionId,
    ).toBeNull();

    expectOk(await saveProcedureDraft({ procedureId: created.procedureId, content }));
    const steps = world.handle.db
      .select()
      .from(procedureStep)
      .where(eq(procedureStep.versionId, created.versionId))
      .all();
    expect(steps.map((step) => step.title)).toEqual([
      "Open the access panel",
      "Swap both filters",
    ]);
    expect(steps.map((step) => step.seq)).toEqual([0, 1]);
    const checks = world.handle.db
      .select()
      .from(procedureChecklistItem)
      .where(eq(procedureChecklistItem.versionId, created.versionId))
      .all();
    // Two step-level checks plus one final check.
    expect(checks).toHaveLength(3);
    expect(checks.filter((check) => check.stepId === null)).toHaveLength(1);
    expect(checks.find((check) => check.requiresValue === "number")?.unit).toBe("Pa");

    // Saving again replaces the children rather than duplicating them.
    expectOk(await saveProcedureDraft({ procedureId: created.procedureId, content }));
    expect(
      world.handle.db
        .select()
        .from(procedureStep)
        .where(eq(procedureStep.versionId, created.versionId))
        .all(),
    ).toHaveLength(2);

    const published = expectOk(
      await publishProcedureDraft({
        procedureId: created.procedureId,
        changeNote: "First written-down version",
      }),
    );
    expect(published.version).toBe(1);
    const afterPublish = world.handle.db
      .select()
      .from(procedure)
      .where(eq(procedure.id, created.procedureId))
      .get();
    expect(afterPublish?.currentVersionId).toBe(published.versionId);
    expect(
      world.handle.db
        .select()
        .from(procedureVersion)
        .where(eq(procedureVersion.id, published.versionId))
        .get()?.status,
    ).toBe("published");

    // Publishing twice has nothing to publish — the draft is gone.
    expect(
      expectFail(await publishProcedureDraft({ procedureId: created.procedureId })).error,
    ).toBe("no_draft");

    // Editing forks v2 as a copy, leaving v1 exactly as it was.
    const forked = expectOk(await startProcedureDraft({ procedureId: created.procedureId }));
    expect(forked.created).toBe(true);
    versions = world.handle.db
      .select()
      .from(procedureVersion)
      .where(eq(procedureVersion.procedureId, created.procedureId))
      .all();
    expect(versions).toHaveLength(2);
    const v1 = versions.find((version) => version.version === 1);
    const v2 = versions.find((version) => version.version === 2);
    expect(v1?.status).toBe("published");
    expect(v2?.status).toBe("draft");
    expect(
      world.handle.db
        .select()
        .from(procedureStep)
        .where(eq(procedureStep.versionId, v1!.id))
        .all(),
    ).toHaveLength(2);
    expect(
      world.handle.db
        .select()
        .from(procedureStep)
        .where(eq(procedureStep.versionId, v2!.id))
        .all(),
    ).toHaveLength(2);

    // Asking again returns the existing draft rather than piling up versions.
    const again = expectOk(await startProcedureDraft({ procedureId: created.procedureId }));
    expect(again.created).toBe(false);
    expect(again.versionId).toBe(forked.versionId);

    const revisedStep = { ...content.steps[0]!, title: "Switch off the unit before opening the panel" };
    expectOk(await saveProcedureDraft({
      procedureId: created.procedureId,
      content: { ...content, steps: [revisedStep, ...content.steps.slice(1)] },
    }));
    const whileDrafted = read();
    expect(whileDrafted?.shown?.versionId).toBe(published.versionId);
    expect(whileDrafted?.shown?.steps[0]?.title).toBe("Open the access panel");
    expect(whileDrafted?.editor?.version.versionId).toBe(forked.versionId);
    expect(whileDrafted?.editor?.version.steps[0]?.title).toBe(revisedStep.title);
    expect(read(forked.versionId)).toMatchObject({ shown: null, editor: null });

    // Publishing v2 supersedes v1 without deleting it.
    expectOk(await publishProcedureDraft({ procedureId: created.procedureId }));
    expect(
      world.handle.db.select().from(procedureVersion).where(eq(procedureVersion.id, v1!.id)).get()
        ?.status,
    ).toBe("superseded");

    expect(read()?.shown?.steps[0]?.title).toBe(revisedStep.title);
    expect(read(published.versionId)).toMatchObject({
      shown: { versionId: published.versionId, status: "superseded" },
      editor: null,
    });

    // And the discarded draft path leaves the published version in force.
    expectOk(await startProcedureDraft({ procedureId: created.procedureId }));
    expectOk(await discardProcedureDraft({ procedureId: created.procedureId }));
    expect(
      world.handle.db
        .select()
        .from(procedureVersion)
        .where(eq(procedureVersion.procedureId, created.procedureId))
        .all(),
    ).toHaveLength(2);
  });

  it("leaves a draft editable after a reversed reference range", async () => {
    const created = expectOk(await createProcedure({ title: "Check page numbers" }));
    const save = (pageFrom: number | null) => saveProcedure({
      procedureId: created.procedureId, expectedVersionId: created.versionId,
      content: { ...content, references: [{ ...content.references[0]!, pageFrom, pageTo: 2 }] },
    });
    expect(expectFail(await save(null)).error).toBe("page_range");
    expect(expectFail(await save(10)).error).toBe("page_range");
    expectOk(await save(2));
  });

  it("preserves references to uploaded files when an editor publishes an unrelated change", async () => {
    const attachmentId = "fixture-procedure-manual";
    writeTx(world.handle.db, (tx) => {
      tx.insert(attachment).values({
        id: attachmentId, kind: "manual", mime: "application/pdf", byteSize: 1024,
        sha256: "b".repeat(64), storagePath: "2026/09/filter.pdf", originalFilename: "filter.pdf",
        createdAtMs: clock.now(), updatedAtMs: clock.now(),
      }).run();
    });
    const created = expectOk(await createProcedure({ title: "Procedure with manual" }));
    const first = expectOk(await saveProcedure({
      procedureId: created.procedureId,
      expectedVersionId: created.versionId,
      content: { ...content, references: [{ ...content.references[0]!, attachmentId }] },
    }));
    const editor = loadProcedureDetail(world.handle.db, created.procedureId)?.editor;
    expect(editor?.version.references[0]?.attachmentId).toBe(attachmentId);
    expectOk(await saveProcedure({
      procedureId: created.procedureId,
      expectedVersionId: first.versionId,
      content: {
        ...content, safetyNotes: "Wait for the fan to stop.",
        references: procedureReferenceInput(editor!.version.references.map(procedureReferenceEditorValue)),
      },
    }));
    const version = (versionId?: string) => loadProcedureDetail(world.handle.db, created.procedureId, versionId)?.shown;
    expect(version()?.references[0]).toMatchObject({ attachmentId, pageFrom: 14, pageTo: 16 });
    expect(version(first.versionId)?.references[0]).toMatchObject({ attachmentId, pageFrom: 14, pageTo: 16 });
  });

  it("creates an unpublished citation from a real file and lists only current instructions using it", async () => {
    const { db } = world.handle;
    const fileId = "fixture-authoring-source";
    const sourceFile = { id: fileId, page: 2 };
    expect(expectFail(await createProcedure({ title: "Other account", expectedAccountId: "other-member" })).error)
      .toBe("procedure_account_changed");
    expect(expectFail(await createProcedure({ title: "Unknown source", sourceFile })).error).toBe("reference_file_unavailable");
    expect(db.select().from(procedure).all()).toHaveLength(0);
    writeTx(db, tx => tx.insert(attachment).values({
      id: fileId, kind: "pdf", mime: "application/pdf", byteSize: 64, sha256: "c".repeat(64),
      storagePath: "fixtures/guide.pdf", originalFilename: "guide.pdf", caption: "Equipment guide",
      createdAtMs: clock.now(), updatedAtMs: clock.now(),
    }).run());
    const created = expectOk(await createProcedure({ title: content.title, sourceFile }));
    const editor = loadProcedureDetail(db, created.procedureId)!.editor!;
    expect(editor.version.steps).toEqual([]);
    expect(editor.version.references).toMatchObject([{ attachmentId: fileId, label: "Equipment guide", pageFrom: 2, pageTo: null }]);
    const references = procedureReferenceInput(editor.version.references.map(procedureReferenceEditorValue));
    const backlinks = () => currentInstructionsUsingFile(db, fileId);
    expect(backlinks()).toEqual([]);
    const first = expectOk(await saveProcedure({
      procedureId: created.procedureId, expectedVersionId: created.versionId, content: { ...content, references: [...references, ...references] },
    }));
    expect(backlinks()).toEqual([{ id: created.procedureId, title: content.title }]);
    writeTx(db, tx => tx.update(procedure).set({ archivedAtMs: clock.now() }).where(eq(procedure.id, created.procedureId)).run());
    expect(backlinks()).toEqual([]);
    writeTx(db, tx => tx.update(procedure).set({ archivedAtMs: null }).where(eq(procedure.id, created.procedureId)).run());
    expectOk(await saveProcedure({ procedureId: created.procedureId, expectedVersionId: first.versionId, content: { ...content, references: [] } }));
    expect(backlinks()).toEqual([]);
    expect(loadProcedureDetail(db, created.procedureId, first.versionId)?.shown?.references).toHaveLength(2);
  });

  it("refuses to publish a version with no steps", async () => {
    const created = expectOk(await createProcedure({ title: "Empty" }));
    const failure = expectFail(await publishProcedureDraft({ procedureId: created.procedureId }));
    expect(failure.error).toBe("no_steps");
    const saveFailure = expectFail(
      await saveProcedure({
        procedureId: created.procedureId,
        expectedVersionId: created.versionId,
        content: { ...content, steps: [] },
      }),
    );
    expect(saveFailure.error).toBe("no_steps");
    expect(
      world.handle.db.select().from(procedure).where(eq(procedure.id, created.procedureId)).get()
        ?.currentVersionId,
    ).toBeNull();
  });

  it("saves edits to a published procedure as a new current version in one operation", async () => {
    const created = expectOk(await createProcedure({ title: "Replace the ventilation filters" }));
    const first = expectOk(
      await saveProcedure({
        procedureId: created.procedureId,
        expectedVersionId: created.versionId,
        content,
      }),
    );
    const occurrenceId = makeOccurrence(world, {
      dueDate: "2026-09-08",
      procedureVersionId: first.versionId,
    });

    const editedContent = {
      ...content,
      title: "Replace the ventilation filters and clean the housing",
      steps: content.steps.map((row, index) =>
        index === 0 ? { ...row, title: "Turn the unit off and open the access panel" } : row,
      ),
    };
    const second = expectOk(
      await saveProcedure({
        procedureId: created.procedureId,
        expectedVersionId: first.versionId,
        content: editedContent,
      }),
    );

    expect(second.version).toBe(2);
    expect(
      world.handle.db.select().from(procedure).where(eq(procedure.id, created.procedureId)).get()
        ?.currentVersionId,
    ).toBe(second.versionId);
    expect(
      world.handle.db
        .select()
        .from(procedureVersion)
        .where(eq(procedureVersion.id, first.versionId))
        .get()?.status,
    ).toBe("superseded");
    expect(
      world.handle.db
        .select()
        .from(procedureStep)
        .where(eq(procedureStep.versionId, first.versionId))
        .all()[0]?.title,
    ).toBe("Open the access panel");
    expect(
      world.handle.db
        .select()
        .from(maintenanceOccurrence)
        .where(eq(maintenanceOccurrence.id, occurrenceId))
        .get()?.procedureVersionId,
    ).toBe(first.versionId);
    const later = makeOccurrence(world, {
      title: "Check the upstairs unit", dueDate: "2027-01-30", procedureVersionId: second.versionId,
    });
    makeOccurrence(world, { dueDate: "2026-09-01", procedureVersionId: first.versionId, status: "skipped" });
    makeOccurrence(world, { dueDate: "2026-09-01", title: content.title });
    const openTasks = (version?: string) =>
      loadProcedureDetail(world.handle.db, created.procedureId, version)?.openTasks.map(task => task.id);
    expect(openTasks()).toEqual([occurrenceId, later]);
    expect(openTasks(first.versionId)).toEqual([occurrenceId]);
    expect(openTasks(second.versionId)).toEqual([later]);
    expect(openTasks("missing-version")).toEqual([]);
    expect(
      expectFail(
        await saveProcedure({
          procedureId: created.procedureId,
          expectedVersionId: first.versionId,
          content,
        }),
      ).error,
    ).toBe("version_changed");
  });

  it("refuses to discard the very first draft, which is the whole procedure", async () => {
    const created = expectOk(await createProcedure({ title: "Only draft" }));
    expect(expectFail(await discardProcedureDraft({ procedureId: created.procedureId })).error).toBe(
      "first_draft",
    );
  });

  it("gives each procedure a unique slug", async () => {
    const first = expectOk(await createProcedure({ title: "Clean the gutters" }));
    const second = expectOk(await createProcedure({ title: "Clean the gutters" }));
    const slugs = world.handle.db
      .select()
      .from(procedure)
      .all()
      .filter((row) => row.id === first.procedureId || row.id === second.procedureId)
      .map((row) => row.slug);
    expect(new Set(slugs).size).toBe(2);
    expect(slugs).toContain("clean-the-gutters");
  });
});

describe("bookProfessional", () => {
  it("records the appointment without completing the task or moving the due date", async () => {
    const planId = makePlan(world, { rule: SIX_MONTHS, anchorDate: "2026-03-08" });
    const occurrenceId = makeOccurrence(world, { planId, dueDate: "2026-09-08", status: "due" });
    const provider = expectOk(
      await createProvider({ name: "Ilmastointi Oy", trade: "hvac", phone: "+358 40 000 0000" }),
    );

    const data = expectOk(
      await bookProfessional({
        occurrenceId,
        providerId: provider.providerId,
        scheduledDate: "2026-09-25",
        startTime: "08:00",
        endTime: "12:00",
        windowNote: "between 8 and 12",
        reference: "TT-4412",
      }),
    );
    expect(data.postponedTo).toBeNull();

    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    // Decorated, not closed, and not moved.
    expect(occ?.serviceBookingId).toBe(data.bookingId);
    expect(occ?.status).toBe("due");
    expect(occ?.dueDate).toBe("2026-09-08");
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);

    const booking = world.handle.db
      .select()
      .from(serviceBooking)
      .where(eq(serviceBooking.id, data.bookingId))
      .get();
    expect(booking?.status).toBe("requested");
    expect(booking?.scheduledLocalDate).toBe("2026-09-25");
    expect(booking?.windowNote).toBe("between 8 and 12");

    // Booking twice is refused rather than silently replacing the appointment.
    expect(
      expectFail(
        await bookProfessional({ occurrenceId, providerId: provider.providerId }),
      ).error,
    ).toBe("already_booked");
  });

  it("moves the due date only when that is asked for explicitly", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    const provider = expectOk(await createProvider({ name: "Piippumestari" }));
    const data = expectOk(
      await bookProfessional({
        occurrenceId,
        providerId: provider.providerId,
        scheduledDate: "2026-09-25",
        alsoPostponeToAppointment: true,
      }),
    );
    expect(data.postponedTo).toBe("2026-09-25");
    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.dueDate).toBe("2026-09-25");
    // The honest record of when it was first due survives.
    expect(occ?.originalDueDate).toBe("2026-09-08");
  });

  it("attendance is still not a completion, and cancelling clears the decorator", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    const provider = expectOk(await createProvider({ name: "Putkimies" }));
    const booked = expectOk(
      await bookProfessional({ occurrenceId, providerId: provider.providerId }),
    );

    expectOk(
      await updateBooking({ bookingId: booked.bookingId, occurrenceId, status: "attended" }),
    );
    let occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.status).toBe("due");
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);

    expectOk(
      await updateBooking({ bookingId: booked.bookingId, occurrenceId, status: "cancelled" }),
    );
    occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.serviceBookingId).toBeNull();
  });

  it("refuses to book a closed task", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "skipped" });
    const provider = expectOk(await createProvider({ name: "Sähkömies" }));
    expect(
      expectFail(await bookProfessional({ occurrenceId, providerId: provider.providerId })).error,
    ).toBe("occurrence_not_open");
  });
});

it("offers only this installed unit’s available supplies and counts just a chosen amount in scheduled demand", async () => {
  const { db } = world.handle;
  const unit = makeAsset(world);
  const other = makeAsset(world);
  const fluid = makePart(world, { name: "Fixture oil", unit: "l", trackingMode: "measured" });
  const unrelated = makePart(world);
  const archived = makePart(world);
  addConsumable(world, unit, fluid, 375, "fluid");
  addConsumable(world, unit, fluid, 125, "other");
  addConsumable(world, unit, archived, 1000);
  addConsumable(world, other, unrelated, 2000);
  writeTx(db, tx => tx.update(part).set({ archivedAtMs: clock.now() }).where(eq(part.id, archived)).run());

  const choices = readEquipmentSupplies(db, unit);
  expect(choices.map(row => [row.partId, row.qtyMilli, row.role])).toEqual([[fluid, 375, "fluid"], [fluid, 125, "other"]]);
  expect(readEquipmentSupplies(db, "missing")).toEqual([]);
  const chosen = choices[0]!;
  const plan = planFields(unit, { materials: [{ partId: chosen.partId, qtyMilli: chosen.qtyMilli, isRequired: true }] });
  const input = { plan, seed: { kind: "first_due_date", date: "2026-09-10" }, expectedAccountId: world.lucas.id,
    expectedMaterialUnits: [{ partId: fluid, unit: "l", isKit: false }] };
  signIn(world.marja.id);
  expect(expectFail(await createPlan(input)).error).toBe("plan_material_account_changed");
  signIn(world.lucas.id);
  writeTx(db, tx => tx.update(part).set({ unit: "ml" }).where(eq(part.id, fluid)).run());
  expect(expectFail(await createPlan(input))).toMatchObject({ error: "plan_material_unit_changed", details: { partId: fluid, currentUnit: "ml" } });
  expect(db.select().from(maintenancePlan).all()).toHaveLength(0);
  writeTx(db, tx => tx.update(part).set({ unit: "l" }).where(eq(part.id, fluid)).run());
  const { planId, firstOccurrenceId } = expectOk(await createPlan(input));
  expect(loadTaskDetail(db, firstOccurrenceId!)?.materials).toMatchObject([{ partId: fluid, expectedQtyMilli: 375 }]);
  const demand = reorderSuggestions(db, { today: "2026-09-08", horizonDays: 30 });
  expect(demand.find(row => row.partId === fluid)).toMatchObject({ onHandMilli: 0, expectedDemandMilli: 375 });
  expect(demand.find(row => row.partId === unrelated)?.expectedDemandMilli).toBe(0);
  expect(db.select().from(stockTransaction).all()).toHaveLength(0);

  writeTx(db, tx => tx.update(part).set({ archivedAtMs: clock.now() }).where(eq(part.id, fluid)).run());
  expect(expectFail(await updatePlan({ planId, plan, expectedMaterialUnits: input.expectedMaterialUnits })))
    .toMatchObject({ error: "plan_material_unit_changed", details: { partId: fluid, currentUnit: null } });
  expect(db.select().from(planMaterial).all()).toMatchObject([{ partId: fluid, qtyMilli: 375 }]);
  signIn(world.marja.id);
  expect(expectFail(await updatePlan({ planId, plan, expectedAccountId: world.lucas.id })).error).toBe("plan_material_account_changed");
  expectOk(await updatePlan({ planId, plan: planFields(other) }));
  signIn(world.lucas.id);
  expect(expectFail(await updatePlan({ planId, plan, expectedTarget: `asset:${unit}`, targetReviewed: true })).error).toBe("plan_target_changed");
  expect(db.select().from(planMaterial).all()).toHaveLength(0);
  writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, unit)).run());
  expect(readEquipmentSupplies(db, unit)).toEqual([]);
});
