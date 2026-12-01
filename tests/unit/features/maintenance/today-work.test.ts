import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { writeTx } from "@/db/client";
import { completion, maintenanceOccurrence, serviceBooking, serviceProvider } from "@/db/schema";
import { block, postpone, unblock } from "@/domain/occurrence";
import { completeOccurrence } from "@/domain/completion";
import { WorkFilters } from "@/app/(app)/today/WorkFilters";
import { loadTodayWork } from "@/server/queries/maintenance/today";
import { TODAY_QUEUES, type TodayQueue } from "@/features/maintenance/todayFilters";
import { makeOccurrence, makeWorld, type TestWorld } from "../../domain/fixtures";
vi.mock("server-only", () => ({}));

const today = "2026-09-08";
const day30 = "2026-10-08";
const day31 = "2026-10-09";
let world: TestWorld;
beforeEach(() => { world = makeWorld("2026-09-08T10:00:00+03:00"); });
afterEach(() => world.close());
const work = (queue: TodayQueue, mine = false) => loadTodayWork(world.handle.db, today, world.lucas.id, queue, mine);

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
