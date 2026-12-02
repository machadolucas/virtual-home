import { eq } from "drizzle-orm";
import { asset } from "@/db/schema/assets";
import { maintenancePlan } from "@/db/schema/maintenance";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PlanList } from "@/app/(app)/plans/PlanList";
import { writeTx } from "@/db/client";
import { replaceAsset } from "@/domain/assets";
import { completeOccurrence, voidCompletion } from "@/domain/completion";
import { cancelPlan, createOccurrenceForPlan, reopen, skip } from "@/domain/occurrence";
import { plansWaitingForStart } from "@/server/queries/maintenance/planSetup";
import { loadPlansNeedingSetup } from "@/server/queries/maintenance/today";
import { loadPlanDetail, loadPlans } from "@/server/queries/maintenance/plans";
import { readAssetDetail } from "@/server/queries/assets/detail";
import { makeAsset, makeOccurrence, makePlan, makeWorld, type TestWorld } from "../../domain/fixtures";

vi.mock("server-only", () => ({}));

const today = "2026-09-08";
const once = { v: 1, kind: "one_off" } as const;
let world: TestWorld;
beforeEach(() => { world = makeWorld("2026-09-08T10:00:00+03:00"); });
afterEach(() => world.close());

function taskFor(plan: string) {
  const task = writeTx(world.handle.db, tx => createOccurrenceForPlan(tx, world.ctx, plan));
  if (!task) throw new Error("Fixture should generate an open task");
  return task.id;
}

function directory() {
  return renderToStaticMarkup(createElement(PlanList, {
    plans: loadPlans(world.handle.db), members: [], today, tz: world.ctx.tz,
  }));
}

it("keeps a closed one-time job on the serviced unit when its plan moves to a replacement", () => {
  const assetId = makeAsset(world);
  const planId = makePlan(world, { assetId, rule: once, anchorDate: today });
  const task = taskFor(planId);
  const { completion } = completeOccurrence(world.handle, world.ctx, {
    occurrenceId: task, completedAtMs: world.clock.now(), requestId: "work-on-original-unit", outcome: "partial",
  });
  const { newAsset } = writeTx(world.handle.db, tx => replaceAsset(tx, world.ctx, {
    oldAssetId: assetId, newAsset: { name: "Replacement unit" }, replacedOn: today, reason: "failure",
  }));
  const options = { today, nowMs: world.clock.now(), batteryThresholdPct: 20, batteryStaleHours: 24 };
  const original = readAssetDetail(world.handle.db, assetId, options);
  const replacement = readAssetDetail(world.handle.db, newAsset.id, options);
  expect(original?.pastOneTimeWork).toMatchObject([{ id: task, receipt: { id: completion.id, outcome: "partial" } }]);
  expect(replacement?.pastOneTimeWork).toEqual([]);
  expect(replacement?.plans).toMatchObject([{ id: planId, hasClosedOneTimeTask: true }]);
});

it("shows actual open tasks first and links closed one-time work to its receipt or skipped task", () => {
  const duePlan = makePlan(world, { title: "Sort spare keys", rule: once, anchorDate: today });
  const due = taskFor(duePlan);
  const laterPlan = makePlan(world, { title: "Air mattresses", rule: once, anchorDate: "2026-12-10" });
  const later = taskFor(laterPlan);
  const donePlan = makePlan(world, { title: "Repair garden latch", rule: once, anchorDate: today });
  const done = taskFor(donePlan);
  const skippedPlan = makePlan(world, { title: "Return spare hinge", rule: once, anchorDate: today });
  const skipped = taskFor(skippedPlan);

  const { completion } = completeOccurrence(world.handle, world.ctx, {
    occurrenceId: done, requestId: "repair-latch", completedAtMs: world.clock.now(),
    completedAtPrecision: "month", outcome: "partial",
  });
  writeTx(world.handle.db, tx => skip(tx, world.ctx, skipped, "Spare already returned"));

  const html = directory();
  const [open, past] = html.split("<details");
  expect(open).toContain("Open tasks");
  expect(open).toContain(`href="/tasks/${due}"`);
  expect(open).toContain(`href="/tasks/${later}"`);
  expect(open!.indexOf(due)).toBeLessThan(open!.indexOf(later));
  expect(open).not.toContain(donePlan);
  expect(open).not.toContain(skippedPlan);
  expect(past).toContain("Past one-time work (2)");
  expect(html).not.toMatch(/<details[^>]*\bopen\b/);
  expect(past).toContain(`href="/plans/${donePlan}"`);
  expect(past).toContain(`href="/history/completions/${completion.id}"`);
  expect(past).toContain("Partly done · Sep 2026");
  expect(past).toContain(`href="/tasks/${skipped}"`);
  expect(past).toContain("Skipped · View task");

  writeTx(world.handle.db, tx => reopen(tx, world.ctx, skipped));
  const [reopened, remaining] = directory().split("<details");
  expect(reopened).toContain(`href="/tasks/${skipped}"`);
  expect(remaining).toContain("Past one-time work (1)");
  expect(remaining).not.toContain(skippedPlan);
  voidCompletion(world.handle, world.ctx, {
    completionId: completion.id, reason: "Wrong task", requestId: "void-latch",
  });
  const restored = directory();
  expect(restored).toContain(`href="/tasks/${done}"`);
  expect(restored).not.toContain(completion.id);
  expect(restored).not.toContain("Past one-time work");
});

it("keeps the setup action, a paused plan and an ungenerated plan available without claiming work was scheduled", () => {
  const setup = makePlan(world, { title: "Check pump seal", rule: once, status: "paused" });
  const paused = makePlan(world, { title: "Replace mesh", rule: once, anchorDate: today, status: "paused" });
  const waiting = makePlan(world, { title: "Inspect meter", rule: once, anchorDate: today });
  const cancelled = makePlan(world, { title: "Clean old vent", rule: once, anchorDate: today });
  taskFor(cancelled);
  writeTx(world.handle.db, tx => cancelPlan(tx, world.ctx, cancelled, "Vent removed"));
  const html = directory();
  expect(html).toContain("Waiting for a starting point");
  expect(html).toContain(`href="/plans/${setup}"`);
  expect(html).toContain("Set starting point");
  expect(html).toContain("Plans without an open task");
  expect(html).toContain(`href="/plans/${paused}"`);
  expect(html).toContain(">Paused<");
  expect(html).toContain(`href="/plans/${waiting}"`);
  expect(html).not.toContain(cancelled);
  expect(html).not.toContain("Open tasks");
  expect(html).not.toContain("Past one-time work");
});

it("keeps a recurring plan and its successor visible after work is recorded", () => {
  const plan = makePlan(world, {
    title: "Check filters", rule: { v: 1, kind: "interval_from_completion", every: 3, unit: "month" },
    anchorDate: "2026-06-08",
  });
  const id = taskFor(plan);
  const { completion, next } = completeOccurrence(world.handle, world.ctx, {
    occurrenceId: id, completedAtMs: world.clock.now(), requestId: "check-filters",
  });
  expect(next).not.toBeNull();
  const html = directory();
  expect(html).toContain(`href="/tasks/${next!.id}"`);
  expect(html).toContain(`href="/history/completions/${completion.id}"`);
  expect(html).not.toContain("Past one-time work");
});

it("offers the same actionable starting points on equipment, Today and the saved plan", () => {
  const db = world.handle.db;
  const assetId = makeAsset(world);
  const oldUnit = makeAsset(world);
  const rule = { v: 1, kind: "interval_from_completion", every: 6, unit: "month" } as const;
  const waiting = makePlan(world, { assetId, rule, status: "paused" });
  const undatedOnce = makePlan(world, { assetId, rule: once, status: "paused" });
  const finished = makePlan(world, { assetId, rule: once });
  makeOccurrence(world, { assetId, planId: finished, status: "skipped", dueDate: today });
  const moved = makePlan(world, { assetId, rule, status: "active" });
  makeOccurrence(world, { assetId: oldUnit, planId: moved, dueDate: "2026-09-01", status: "due" });
  makePlan(world, { assetId, rule, anchorDate: today, status: "paused" });
  makePlan(world, { assetId, rule, status: "cancelled" });
  makePlan(world, { assetId, rule: { v: 1, kind: "condition" } });
  const unreadable = makePlan(world, { assetId, rule });
  writeTx(db, tx => tx.update(maintenancePlan).set({ recurrenceJson: "{}" }).where(eq(maintenancePlan.id, unreadable)).run());

  const detail = readAssetDetail(db, assetId, { today, nowMs: world.clock.now(), batteryThresholdPct: 20, batteryStaleHours: 24 })!;
  const expected = new Set([waiting, undatedOnce]);
  expect(new Set(detail.plans.filter(p => p.needsSetup).map(p => p.id))).toEqual(expected);
  expect(new Set(loadPlansNeedingSetup(db).map(p => p.id))).toEqual(expected);
  expect(new Set(loadPlans(db, true).filter(p => p.needsSetup).map(p => p.id))).toEqual(expected);
  for (const plan of detail.plans) expect(loadPlanDetail(db, plan.id)?.needsSetup).toBe(expected.has(plan.id));
  expect(detail.openTasks).toHaveLength(0);
  expect(detail.pastOneTimeWork).toMatchObject([{ planId: finished, status: "skipped" }]);
  writeTx(db, tx => tx.update(asset).set({ status: "retired" }).where(eq(asset.id, assetId)).run());
  expect(loadPlansNeedingSetup(db)).toHaveLength(0);
  expect(loadPlans(db).some(p => p.needsSetup)).toBe(false);
  expect(loadPlanDetail(db, waiting)).toMatchObject({ needsSetup: false, needsActiveTargetForSetup: true });
  const retired = readAssetDetail(db, assetId, { today, nowMs: world.clock.now(), batteryThresholdPct: 20, batteryStaleHours: 24 });
  expect(retired?.plans.some(p => p.needsSetup)).toBe(false);
});

it("looks up waiting schedules by plan ID when one-time history must also be checked", () => {
  const { db, sqlite } = world.handle;
  const intervalId = makePlan(world, { rule: { v: 1, kind: "interval_from_completion", every: 6, unit: "month" } });
  const onceId = makePlan(world, { rule: once });
  const rows = db.select().from(maintenancePlan).all();
  const prepare = vi.spyOn(sqlite, "prepare");
  try {
    expect(plansWaitingForStart(db, rows)).toEqual(new Set([intervalId, onceId]));
    const statement = prepare.mock.calls.map(([text]) => text).find(text =>
      text.startsWith("select distinct") && text.includes("maintenance_occurrence"));
    if (!statement) throw new Error("Missing scheduled-work lookup");
    const steps = sqlite.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(intervalId, onceId, onceId) as { detail: string }[];
    expect(steps.map(step => step.detail).join(" ")).toMatch(/SEARCH maintenance_occurrence USING COVERING INDEX ix_occ_plan_status \(plan_id=/);
  } finally {
    prepare.mockRestore();
  }
});
