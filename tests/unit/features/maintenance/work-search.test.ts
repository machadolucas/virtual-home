import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { asset, location, maintenancePlan, system } from "@/db/schema";
import { completeOccurrence } from "@/domain/completion";
import { createOccurrenceForPlan } from "@/domain/occurrence";
import { addDaysLocal } from "@/domain/time";
import { searchRecords } from "@/server/queries/search";
import { makeAsset, makeOccurrence, makePlan, makeWorld, type TestWorld } from "../../domain/fixtures";

vi.mock("server-only", () => ({}));

let world: TestWorld;
beforeEach(() => { world = makeWorld("2026-09-01T10:00:00+03:00"); });
afterEach(() => world.close());

function work(query: string, kind: "plans" | "tasks", limit = 25, offset = 0) {
  return searchRecords(world.handle.db, query, { kind, limit, offset })[0]?.hits ?? [];
}

function startPlan(id: string) {
  const occurrence = writeTx(world.handle.db, tx => createOccurrenceForPlan(tx, world.ctx, id));
  if (!occurrence) throw new Error("Expected an open fixture task");
  return occurrence;
}

it("puts the open recurring task ahead of nine earlier closures in both previews and every page", () => {
  const title = "Replace air filter";
  const assetId = makeAsset(world, { name: "Heat exchanger" });
  const planId = makePlan(world, { title, assetId, anchorDate: "2026-08-31", rule: { v: 1, kind: "interval_from_completion", every: 1, unit: "day" } });
  let task = startPlan(planId);
  const closed: string[] = [];
  for (let day = 0; day < 9; day++) {
    world.clock.advanceToLocal(`${addDaysLocal("2026-09-01", day)}T10:00`, world.tz);
    const { next } = completeOccurrence(world.handle, world.ctx, {
      occurrenceId: task.id, completedAtMs: world.clock.now(), requestId: `filter-search-cycle-${day}`,
      outcome: day === 8 ? "partial" : "done",
    });
    if (!next) throw new Error("Expected a scheduled successor");
    closed.unshift(task.id);
    task = next;
  }
  const first = { id: task.id, label: title, href: `/tasks/${task.id}`, secondary: "Open · Due 10 Sep 2026 · Heat exchanger" };
  for (const limit of [4, 8]) {
    const preview = work(title, "tasks", limit);
    expect(preview[0]).toEqual(first);
    expect(preview[1]).toMatchObject({ id: closed[0], secondary: "Partly done · Was due 9 Sep 2026 · Heat exchanger" });
  }
  expect([0, 4, 8].flatMap(offset => work(title, "tasks", 4, offset).map(hit => hit.id))).toEqual([task.id, ...closed]);
  const earlier = makeOccurrence(world, { title, dueDate: "2026-09-05", assetId });
  expect(work("exchanger filter", "tasks", 2).map(hit => hit.id)).toEqual([earlier, task.id]);
});

it("matches words across each plan or task's own equipment, room or system and identifies the target", () => {
  const db = world.handle.db;
  const title = "Inspect filter";
  const unitId = makeAsset(world, { name: "Air exchanger" });
  const once = { v: 1, kind: "one_off" } as const;
  const create = () => makePlan(world, { title, assetId: unitId, anchorDate: "2026-09-01", rule: once });
  const onEquipment = create(), inRoom = create(), onSystem = create();
  const stamps = { createdAtMs: world.clock.now(), updatedAtMs: world.clock.now() };
  writeTx(db, tx => {
    tx.insert(location).values([
      { id: "property", slug: "property", name: "Fixture property", kind: "property", ...stamps },
      { id: "house", slug: "house", name: "Fixture house", kind: "building", parentId: "property", ...stamps },
      { id: "floor", slug: "ground", name: "Ground floor", kind: "floor", parentId: "house", ...stamps },
      { id: "studio", slug: "studio", name: "Studio", kind: "room", parentId: "floor", ...stamps },
      { id: "workshop", slug: "workshop", name: "Workshop", kind: "room", parentId: "floor", ...stamps },
    ]).run();
    tx.insert(system).values({ id: "water", name: "Water circuit", kind: "water", ...stamps }).run();
    tx.update(asset).set({ locationId: "studio" }).where(eq(asset.id, unitId)).run();
    tx.update(maintenancePlan).set({ assetId: null, locationId: "workshop" }).where(eq(maintenancePlan.id, inRoom)).run();
    tx.update(maintenancePlan).set({ assetId: null, systemId: "water" }).where(eq(maintenancePlan.id, onSystem)).run();
  });
  const equipmentTask = startPlan(onEquipment), roomTask = startPlan(inRoom), systemTask = startPlan(onSystem);
  for (const [q, target, planId, taskId] of [
    ["exchanger   filter STUDIO", "Air exchanger · Studio", onEquipment, equipmentTask.id],
    ["workshop filter", "Workshop", inRoom, roomTask.id],
    ["filter water", "Water circuit", onSystem, systemTask.id],
  ] as const) {
    expect(work(q, "plans")).toEqual([{ id: planId, label: title, secondary: target, href: `/plans/${planId}` }]);
    expect(work(q, "tasks")).toEqual([{ id: taskId, label: title, secondary: `Open · Due 1 Sep 2026 · ${target}`, href: `/tasks/${taskId}` }]);
  }
  expect(work("studio workshop filter", "tasks")).toEqual([]);
  expect(work("filter _ircuit", "plans")).toEqual([]);
  expect(work("filter %ircuit", "tasks")).toEqual([]);

  const replacement = makeAsset(world, { name: "Replacement unit" });
  writeTx(db, tx => tx.update(maintenancePlan).set({ assetId: replacement }).where(eq(maintenancePlan.id, onEquipment)).run());
  expect(work("replacement filter", "plans").map(h => h.id)).toEqual([onEquipment]);
  expect(work("replacement filter", "tasks")).toEqual([]);
  expect(work("exchanger filter", "tasks").map(h => h.id)).toEqual([equipmentTask.id]);
});

it("preserves skipped and cancelled outcomes and does not invent a target on older one-time tasks", () => {
  const title = "Check hallway paint";
  const dueDate = "2026-09-02";
  const skipped = makeOccurrence(world, { title, dueDate, status: "skipped" });
  const cancelled = makeOccurrence(world, { title, dueDate, status: "cancelled" });
  expect(work(title, "tasks")).toEqual([
    { id: skipped, label: title, href: `/tasks/${skipped}`, secondary: "Skipped · Was due 2 Sep 2026" },
    { id: cancelled, label: title, href: `/tasks/${cancelled}`, secondary: "Cancelled · Was due 2 Sep 2026" },
  ]);
});
