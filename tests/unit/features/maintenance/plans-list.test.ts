import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PlanList } from "@/app/(app)/plans/PlanList";
import { writeTx } from "@/db/client";
import { replaceAsset } from "@/domain/assets";
import { completeOccurrence, voidCompletion } from "@/domain/completion";
import { cancelPlan, createOccurrenceForPlan, reopen, skip } from "@/domain/occurrence";
import { loadPlans } from "@/server/queries/maintenance/plans";
import { readAssetDetail } from "@/server/queries/assets/detail";
import { makeAsset, makePlan, makeWorld, type TestWorld } from "../../domain/fixtures";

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
