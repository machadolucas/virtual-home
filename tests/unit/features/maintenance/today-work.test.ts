import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { completion, maintenanceOccurrence, occurrenceProgressItem, procedure, procedureChecklistItem,
  procedureStep, procedureVersion, serviceBooking, serviceProvider } from "@/db/schema";
import { block, postpone, unblock } from "@/domain/occurrence";
import { completeOccurrence } from "@/domain/completion";
import { WorkFilters } from "@/app/(app)/today/WorkFilters";
import { loadTodayWork } from "@/server/queries/maintenance/today";
import { TODAY_QUEUES, type TodayQueue } from "@/features/maintenance/todayFilters";
import { makeOccurrence, makeProcedure, makeWorld, type TestWorld } from "../../domain/fixtures";
vi.mock("server-only", () => ({}));

const today = "2026-09-08";
const day30 = "2026-10-08";
const day31 = "2026-10-09";
let world: TestWorld;
beforeEach(() => { world = makeWorld("2026-09-08T10:00:00+03:00"); });
afterEach(() => world.close());
const work = (queue: TodayQueue, mine = false) => loadTodayWork(world.handle.db, today, world.lucas.id, queue, mine);

it("shows only started progress against the task’s frozen instructions and keeps incomplete checks visible", () => {
  const { db } = world.handle;
  const { procedureId, versionId } = makeProcedure(world, { requiresValue: "number" });
  const task = makeOccurrence(world, { dueDate: today, procedureVersionId: versionId });
  const untouched = makeOccurrence(world, { dueDate: today, procedureVersionId: versionId });
  const open = () => work("attention").tasks.find(row => row.id === task)?.procedureCounts;
  const check = db.select().from(procedureChecklistItem).where(eq(procedureChecklistItem.versionId, versionId)).get()!;
  const stamp = world.clock.now();
  const progress = { occurrenceId: task, changedAtMs: stamp, changedBy: world.lucas.id };
  writeTx(db, tx => {
    tx.insert(procedureStep).values([
      { id: "gauge", versionId, seq: 0, title: "Check gauge" },
      { id: "cover", versionId, seq: 1, title: "Cover", isOptional: true },
    ]).run();
    tx.update(procedureChecklistItem).set({ stepId: "gauge" }).where(eq(procedureChecklistItem.id, check.id)).run();
    tx.insert(procedureChecklistItem).values({ id: "optional", versionId, seq: 0, stepId: "cover", text: "Cover fitted" }).run();
    tx.update(procedureVersion).set({ status: "superseded" }).where(eq(procedureVersion.id, versionId)).run();
    tx.insert(procedureVersion).values({ id: "replacement", procedureId, version: 2, status: "published",
      publishedAtMs: stamp, createdAtMs: stamp, updatedAtMs: stamp }).run();
    tx.update(procedure).set({ currentVersionId: "replacement" }).where(eq(procedure.id, procedureId)).run();
    tx.insert(occurrenceProgressItem).values({ ...progress, id: "value", itemKind: "checklist", stepId: "gauge",
      checklistItemId: check.id, state: "todo" }).run();
  });
  expect(open()).toBeNull();
  writeTx(db, tx => tx.update(occurrenceProgressItem).set({ valueNumber: 0 }).where(eq(occurrenceProgressItem.id, "value")).run());
  expect(open()).toEqual({ total: 2, done: 0, skipped: 0, openChecks: 2 });
  writeTx(db, tx => {
    tx.insert(occurrenceProgressItem).values([
      { ...progress, id: "step1", itemKind: "step", stepId: "gauge", state: "done" },
      { ...progress, id: "step2", itemKind: "step", stepId: "cover", state: "skipped" },
    ]).run();
    tx.update(occurrenceProgressItem).set({ state: "done", valueNumber: null }).where(eq(occurrenceProgressItem.id, "value")).run();
  });
  expect(open()).toEqual({ total: 2, done: 1, skipped: 1, openChecks: 1 });
  writeTx(db, tx => tx.update(occurrenceProgressItem).set({ valueNumber: 0 }).where(eq(occurrenceProgressItem.id, "value")).run());
  expect(open()).toEqual({ total: 2, done: 1, skipped: 1, openChecks: 0 });
  expect(work("attention").tasks.find(row => row.id === untouched)?.procedureCounts).toBeNull();
  expect(work("attention").counts.attention).toBe(2);
  expect(db.select().from(completion).all()).toHaveLength(0);
});

it("takes the same open occurrence from day 30 to Later, and removes it only after completion", () => {
  const db = world.handle.db;
  const id = makeOccurrence(world, { title: "Check window seals", dueDate: today, status: "due" });
  writeTx(db, tx => postpone(tx, world.ctx, id, day30, undefined, today));
  expect(work("upcoming").tasks.map(t => t.id)).toEqual([id]);
  expect(work("later").counts).toEqual({ all: 1, attention: 0, upcoming: 1, waiting: 0, later: 0 });
  writeTx(db, tx => postpone(tx, world.ctx, id, day31, "Visit after delivery", day30));
  const overview = work("all");
  expect(overview.tasks).toEqual([]);
  expect(overview.counts).toEqual({ all: 0, attention: 0, upcoming: 0, waiting: 0, later: 1 });
  expect(work("later").tasks).toMatchObject([{ id, dueDate: day31, originalDueDate: today, status: "pending" }]);
  expect(db.select().from(completion).all()).toHaveLength(0);

  const html = renderToStaticMarkup(createElement(WorkFilters, { ...overview, queue: "all", mine: false }));
  expect(html).toContain("Nothing due in the next 30 days");
  expect(html).toContain('href="/today?queue=later&amp;scope=all"');
  expect(html).toMatch(/>Later <span[^>]*>1<\/span>/);

  completeOccurrence(world.handle, world.ctx, { occurrenceId: id, requestId: "finish-window-check", completedAtMs: world.clock.now() });
  expect(work("later").tasks).toEqual([]);
  expect(work("all").counts.later).toBe(0);
  expect(db.select().from(completion).where(eq(completion.occurrenceId, id)).all()).toHaveLength(1);
});

it("counts the member's assigned and shared work, and finds blocked or booked work in Waiting at any date", () => {
  const add = (dueDate: string, assignee?: string) => makeOccurrence(world, {
    dueDate, assignmentMode: assignee ? "user" : "shared", assigneeUserId: assignee ?? null,
  });
  const mine = add(day31, world.lucas.id);
  const partner = add(day31, world.marja.id);
  const shared = add(day31);
  const blocked = add(day31);
  const booked = add(day31, world.marja.id);
  add(today);
  add(day30);
  for (const status of ["skipped", "cancelled"] as const) makeOccurrence(world, { dueDate: day31, status });
  writeTx(world.handle.db, tx => {
    block(tx, world.ctx, blocked, "Waiting for a seal");
    const audit = { createdAtMs: world.clock.now(), updatedAtMs: world.clock.now() };
    tx.insert(serviceProvider).values({ id: "fixture-provider", name: "Fixture repairer", ...audit }).run();
    tx.insert(serviceBooking).values({ id: "fixture-visit", providerId: "fixture-provider", occurrenceId: booked,
      status: "confirmed", scheduledLocalDate: day31, requestedAtMs: world.clock.now(), ...audit }).run();
    tx.update(maintenanceOccurrence).set({ serviceBookingId: "fixture-visit" }).where(eq(maintenanceOccurrence.id, booked)).run();
  });
  const everyone = work("later");
  expect(everyone.counts).toEqual({ all: 2, attention: 1, upcoming: 1, waiting: 2, later: 3 });
  expect(new Set(everyone.tasks.map(t => t.id))).toEqual(new Set([mine, partner, shared]));
  const scoped = work("later", true);
  expect(scoped.counts).toEqual({ all: 2, attention: 1, upcoming: 1, waiting: 1, later: 2 });
  expect(new Set(scoped.tasks.map(t => t.id))).toEqual(new Set([mine, shared]));
  expect(work("waiting", true).tasks.map(t => t.id)).toEqual([blocked]);
  expect(work("waiting").tasks.find(t => t.id === booked)?.booking?.providerName).toBe("Fixture repairer");
  for (const scope of [false, true]) {
    for (const q of TODAY_QUEUES) {
      const { tasks, counts } = work(q, scope);
      expect(tasks.length).toBe(counts[q]);
    }
  }

  writeTx(world.handle.db, tx => unblock(tx, world.ctx, blocked));
  expect(work("waiting", true).tasks).toEqual([]);
  expect(work("later", true).tasks.map(t => t.id)).toContain(blocked);
  expect(world.handle.db.select().from(completion).all()).toHaveLength(0);
});

it("includes an agreed visit in Overview by its own date and keeps ownership and Waiting intact", () => {
  const db = world.handle.db;
  const taskId = makeOccurrence(world, { dueDate: day31, assignmentMode: "user", assigneeUserId: world.marja.id });
  const now = world.clock.now();
  const booking = {
    id: "fixture-appointment", providerId: "fixture-provider", occurrenceId: taskId,
    requestedAtMs: now, createdAtMs: now, updatedAtMs: now,
  };
  writeTx(db, tx => {
    tx.insert(serviceProvider).values({ id: booking.providerId, name: "Fixture repairer", createdAtMs: now, updatedAtMs: now }).run();
    tx.insert(serviceBooking).values({ ...booking, status: "confirmed", scheduledLocalDate: today }).run();
    tx.update(maintenanceOccurrence).set({ serviceBookingId: booking.id }).where(eq(maintenanceOccurrence.id, taskId)).run();
  });
  const changeVisit = (status: typeof serviceBooking.$inferSelect.status, scheduledLocalDate: string | null) =>
    writeTx(db, tx => tx.update(serviceBooking).set({ status, scheduledLocalDate }).where(eq(serviceBooking.id, booking.id)).run());

  expect(work("all").counts.all).toBe(1);
  expect(work("all").tasks).toMatchObject([{ id: taskId, dueDate: day31, booking: { scheduledLocalDate: today } }]);
  expect(work("all", true).tasks).toEqual([]);
  expect(work("waiting").tasks.map(t => t.id)).toEqual([taskId]);

  changeVisit("rescheduled", day30);
  expect(work("all").tasks.map(t => t.id)).toEqual([taskId]);
  changeVisit("rescheduled", day31);
  expect(work("all").tasks).toEqual([]);
  changeVisit("confirmed", null);
  expect(work("all").tasks).toEqual([]);
  for (const status of ["requested", "attended", "no_show", "cancelled"] as const) {
    changeVisit(status, today);
    expect(work("all").counts.all).toBe(0);
  }
  changeVisit("confirmed", "2026-09-07");
  expect(work("all").tasks).toEqual([]);

  // The due date continues to qualify independently, also when both dates are in range.
  writeTx(db, tx => tx.update(maintenanceOccurrence).set({ dueDate: day30 }).where(eq(maintenanceOccurrence.id, taskId)).run());
  expect(work("all").tasks.map(t => t.id)).toEqual([taskId]);
  changeVisit("rescheduled", today);
  expect(work("all").counts.all).toBe(1);
  expect(work("all").tasks.map(t => t.id)).toEqual([taskId]);

  // Cancellations disconnect the booking. Its old visit date cannot keep a distant task here.
  writeTx(db, tx => tx.update(maintenanceOccurrence).set({ serviceBookingId: null, dueDate: day31 }).where(eq(maintenanceOccurrence.id, taskId)).run());
  expect(work("all").tasks).toEqual([]);
  expect(work("waiting").tasks).toEqual([]);
  expect(work("later").tasks.map(t => t.id)).toEqual([taskId]);
});
