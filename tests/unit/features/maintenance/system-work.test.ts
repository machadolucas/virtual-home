import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { maintenanceOccurrence, maintenancePlan, system, systemAsset } from "@/db/schema";
import { readSystemWork } from "@/server/queries/maintenance/systemWork";
import { loadHistoryTargets } from "@/server/queries/maintenance/history";
import {
  makeAsset, makeOccurrence, makePlan, makeWorld,
  type MakeOccurrenceInput, type MakePlanInput, type TestWorld,
} from "../../domain/fixtures";

vi.mock("server-only", () => ({}));

const today = "2026-09-08";
const systems = [
  { id: "supply", status: "active" },
  { id: "extract", status: "active" },
  { id: "former", status: "decommissioned" },
] as const;
const interval = { v: 1, kind: "interval_from_completion", every: 6, unit: "month" } as const;
let world: TestWorld;
beforeEach(() => {
  world = makeWorld("2026-09-08T10:00:00+03:00");
  writeTx(world.handle.db, tx => tx.insert(system).values(systems.map(row => ({
    ...row, name: row.id, kind: "ventilation" as const, createdAtMs: world.clock.now(), updatedAtMs: world.clock.now(),
  }))).run());
});
afterEach(() => world.close());

it("labels valid history links even before a system has tasks", () => {
  const { db } = world.handle;
  expect(loadHistoryTargets(db, "system:supply")).toMatchObject([{ value: "system:supply", label: "supply" }]);
  expect(loadHistoryTargets(db, "system:unknown")).toEqual([]);
  expect(loadHistoryTargets(db)).toEqual([]);
});

function task(systemId: string, input: MakeOccurrenceInput) {
  const id = makeOccurrence(world, input);
  writeTx(world.handle.db, tx => tx.update(maintenanceOccurrence).set({ systemId })
    .where(eq(maintenanceOccurrence.id, id)).run());
  return id;
}

function schedule(systemId: string, input: MakePlanInput) {
  const id = makePlan(world, input);
  writeTx(world.handle.db, tx => tx.update(maintenancePlan).set({ systemId, assetId: null })
    .where(eq(maintenancePlan.id, id)).run());
  return id;
}

it("keeps open tasks on their original system after a schedule moves, with the original date precision", () => {
  const { db } = world.handle;
  const planId = schedule("supply", { title: "Check filters", rule: interval });
  const check = task("supply", { title: "Inspect intake", dueDate: today, status: "due", planId });
  writeTx(db, tx => tx.update(maintenancePlan).set({ systemId: "extract" }).where(eq(maintenancePlan.id, planId)).run());
  const late = task("supply", { title: "Test", dueDate: "2026-09-07", status: "due" });
  const first = task("supply", {
    title: "Measure", dueDate: "2026-09-02", generationNote: { anchorPrecision: "approx" },
  });
  const second = task("supply", {
    title: "Review", dueDate: "2026-09-02", status: "due", generationNote: { anchorSource: "baseline_approx" },
  });
  const future = task("supply", { title: "Estimate", dueDate: "2026-09-10", generationNote: { anchorPrecision: "approx" } });

  const work = readSystemWork(db, systems, today);
  expect(work.get("supply")).toEqual({
    tasks: [
      { id: first, title: "Measure", due: "Estimated overdue" },
      { id: second, title: "Review", due: "Estimated overdue" },
      { id: late, title: "Test", due: "Overdue by 1 day" },
      { id: check, title: "Inspect intake", due: "Due today" },
      { id: future, title: "Estimate", due: "About 10 Sep 2026" },
    ],
    schedules: [],
  });
  expect(work.get("extract")).toEqual({
    tasks: [],
    schedules: [{
      id: planId, title: "Check filters", recurrence: "Every 6 months after completion", paused: false, needsSetup: false,
    }],
  });
  expect(work.get("former")).toEqual({ tasks: [], schedules: [] });
});

it("excludes member work, closed tasks and unrelated systems while retaining pending one-time tasks", () => {
  const { db } = world.handle;
  const assetId = makeAsset(world);
  writeTx(db, tx => tx.insert(systemAsset).values({ assetId, systemId: "supply" }).run());
  task("supply", { dueDate: today, assetId });
  makeOccurrence(world, { assetId, dueDate: today });
  makePlan(world, { assetId, rule: interval });
  for (const status of ["skipped", "cancelled"] as const) task("supply", { dueDate: today, status });
  task("extract", { dueDate: today });
  schedule("extract", { rule: interval });
  const planId = schedule("supply", { rule: { v: 1, kind: "one_off" } });
  const id = task("supply", { planId, title: "Inspection", dueDate: "2026-09-09" });
  const work = readSystemWork(db, [systems[0]], today);
  expect([...work.keys()]).toEqual(["supply"]);
  expect(work.get("supply")).toEqual({
    tasks: [{ id, title: "Inspection", due: "Due tomorrow" }], schedules: [],
  });
});

it("batches recurring schedules and offers setup only for eligible targets without a starting point or open work", () => {
  const { db, sqlite } = world.handle;
  const waiting = schedule("supply", { rule: interval });
  const paused = schedule("extract", {
    rule: { v: 1, kind: "fixed_yearly", month: 9, day: 1 }, status: "paused", anchorDate: today,
  });
  const former = schedule("former", { rule: interval });
  schedule("supply", { rule: interval, status: "cancelled" });
  schedule("supply", { rule: { v: 1, kind: "condition" } });
  const prepare = vi.spyOn(sqlite, "prepare");
  try {
    expect(readSystemWork(db, [], today).size).toBe(0);
    expect(prepare).not.toHaveBeenCalled();
    const work = readSystemWork(db, systems, today);
    expect(work.get("supply")?.schedules).toMatchObject([{ id: waiting, paused: false, needsSetup: true }]);
    expect(work.get("extract")?.schedules).toMatchObject([{ id: paused, paused: true, needsSetup: false }]);
    expect(work.get("former")?.schedules).toMatchObject([{ id: former, needsSetup: false }]);
    expect(prepare.mock.calls.filter(([sql]) => /^select/i.test(sql))).toHaveLength(3);
  } finally {
    prepare.mockRestore();
  }
});
