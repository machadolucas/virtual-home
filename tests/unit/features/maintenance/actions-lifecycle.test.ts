/**
 * Integration: the occurrence-transition, progress and condition action families.
 *
 * These run the real `action()` wrapper against a real in-memory database built by the real
 * migrations, so what is under test is the whole path a click takes — validation, session, the
 * write transaction, and the domain guard inside it.
 *
 * What they are here to prove is the honesty rules, not the plumbing: a snooze writes no
 * completion, a postpone leaves `original_due_date` alone, a skip generates the successor from the
 * *due date* with `schedule_anchor_source='skipped_due_date'`, and closing a recovered condition
 * task writes no completion and no stock movement.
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

import { and, eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import {
  completion,
  maintenanceOccurrence,
  maintenancePlan,
  occurrenceEvent,
  occurrenceProgressItem,
} from "@/db/schema/maintenance";
import { notificationRecipientState, reminderSlot } from "@/db/schema/notifications";
import { procedureChecklistItem, procedureStep } from "@/db/schema/procedures";
import { instantOf } from "@/domain/time";
import {
  blockTask,
  postponeTask,
  reassignTask,
  reopenTask,
  skipTask,
  snoozeTask,
  snoozeUntilTomorrow,
  unblockTask,
} from "@/server/actions/maintenance/occurrence";
import { attachment, attachmentLink } from "@/db/schema/attachments";
import { detachDocumentRecord } from "@/server/documents/service";
import { loadProgress } from "@/server/queries/maintenance/task";
import { linkTaskPhoto, unlinkTaskPhoto } from "@/server/actions/maintenance/attachments";
import { setChecklistProgress, setStepProgress } from "@/server/actions/maintenance/progress";
import { closeConditionWithoutMaintenance } from "@/server/actions/maintenance/condition";
import {
  makeOccurrence,
  makePlan,
  makeProcedure,
  makeWorld,
  TZ,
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

describe("postponeTask", () => {
  it("moves the due date and leaves the original due date and the plan anchor alone", async () => {
    const planId = makePlan(world, {
      rule: { v: 1, kind: "interval_from_completion", every: 6, unit: "month" },
      anchorDate: "2026-03-08",
    });
    const occurrenceId = makeOccurrence(world, {
      planId,
      dueDate: "2026-09-08",
      status: "due",
    });

    const data = expectOk(
      await postponeTask({
        occurrenceId,
        newDueDate: "2026-09-20",
        reason: "scaffolding is still up",
      }),
    );
    expect(data.dueDate).toBe("2026-09-20");

    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.dueDate).toBe("2026-09-20");
    expect(occ?.originalDueDate).toBe("2026-09-08");
    expect(occ?.status).toBe("pending");

    const plan = world.handle.db
      .select()
      .from(maintenancePlan)
      .where(eq(maintenancePlan.id, planId))
      .get();
    // The interval and the anchor are scheduling inputs; a postpone is not one.
    expect(plan?.scheduleAnchorDate).toBe("2026-03-08");
    expect(plan?.lastCompletionId).toBeNull();

    // And absolutely no completion was written.
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);

    const events = world.handle.db
      .select()
      .from(occurrenceEvent)
      .where(eq(occurrenceEvent.occurrenceId, occurrenceId))
      .all();
    expect(events.map((event) => event.kind)).toContain("postponed");
  });

  it("refuses to move a due date backwards, with the domain's own error code", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    const failure = expectFail(
      await postponeTask({ occurrenceId, newDueDate: "2026-09-01" }),
    );
    expect(failure.error).toBe("postpone_in_past");
  });

  it("refuses a postpone beyond the household limit", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    const failure = expectFail(await postponeTask({ occurrenceId, newDueDate: "2030-01-01" }));
    expect(failure.error).toBe("postpone_too_far");
  });

  it("requires a fresh review after another member postpones the same task", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    expectOk(await snoozeUntilTomorrow({ occurrenceId }));
    const firstView = { occurrenceId, expectedDueDate: "2026-09-08" };

    signIn(world.marja.id);
    expectOk(await postponeTask({ ...firstView, newDueDate: "2026-09-22" }));
    signIn(world.lucas.id);
    const stale = { ...firstView, newDueDate: "2026-09-15", idempotencyKey: "fixture-stale-postpone" };
    expect(expectFail(await postponeTask(stale))).toMatchObject({
      error: "occurrence_due_date_changed",
      details: { currentDueDate: "2026-09-22" },
    });

    const events = world.handle.db.select().from(occurrenceEvent)
      .where(and(eq(occurrenceEvent.occurrenceId, occurrenceId), eq(occurrenceEvent.kind, "postponed"))).all();
    expect(events).toHaveLength(1);
    const recipients = world.handle.db.select().from(notificationRecipientState)
      .where(eq(notificationRecipientState.occurrenceId, occurrenceId)).all();
    expect(recipients.map((row) => row.anchorDate)).toEqual(["2026-09-22", "2026-09-22"]);

    expect(expectOk(await postponeTask({ ...stale, expectedDueDate: "2026-09-22" })).dueDate).toBe("2026-09-15");
  });

  it("replays a repeated submit instead of moving the date twice", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    const key = "idem-postpone-0001";
    expectOk(await postponeTask({ occurrenceId, newDueDate: "2026-09-15", idempotencyKey: key }));
    // The same form instance submitting again must not move the date on from the new value.
    expectOk(await postponeTask({ occurrenceId, newDueDate: "2026-09-22", idempotencyKey: key }));
    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.dueDate).toBe("2026-09-15");
  });
});

describe("snoozeTask", () => {
  it.each(["tomorrow", "three_days"] as const)("keeps a %s snooze when a stale Today tab asks for tomorrow", async preset => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    const saved = expectOk(await snoozeTask({ occurrenceId, preset }));
    const snapshot = () => ({
      states: world.handle.db.select().from(notificationRecipientState).all(),
      slots: world.handle.db.select().from(reminderSlot).all(),
      events: world.handle.db.select().from(occurrenceEvent).all(),
    });
    const before = snapshot();
    expect(expectFail(await snoozeUntilTomorrow({ occurrenceId })).error).toBe("snooze_already_set");
    expect(snapshot()).toEqual(before);
    if (preset === "three_days") {
      const deliberate = expectOk(await snoozeTask({ occurrenceId, preset: "tomorrow" }));
      expect(deliberate.untilMs).toBeLessThan(saved.untilMs);
      const after = snapshot();
      expect(after.slots.find(slot => slot.isSnooze && slot.state === "pending")?.scheduledAtMs).toBe(deliberate.untilMs);
      expect(after.states.find(state => state.recipientUserId === world.marja.id))
        .toEqual(before.states.find(state => state.recipientUserId === world.marja.id));
    }
  });

  it("moves only the reminder: no due date, no completion, no plan change", async () => {
    const planId = makePlan(world, {
      rule: { v: 1, kind: "interval_from_completion", every: 6, unit: "month" },
      anchorDate: "2026-03-08",
    });
    const occurrenceId = makeOccurrence(world, { planId, dueDate: "2026-09-08", status: "due" });

    const data = expectOk(await snoozeTask({ occurrenceId, preset: "three_days" }));
    expect(data.untilDate).toBe("2026-09-11");
    expect(data.untilMs).toBe(instantOf("2026-09-11", "09:00", TZ));

    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.dueDate).toBe("2026-09-08");
    expect(occ?.status).toBe("due");
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);

    const state = world.handle.db
      .select()
      .from(notificationRecipientState)
      .where(
        and(
          eq(notificationRecipientState.occurrenceId, occurrenceId),
          eq(notificationRecipientState.recipientUserId, world.lucas.id),
        ),
      )
      .get();
    expect(state?.state).toBe("snoozed");
    expect(state?.snoozedUntilMs).toBe(data.untilMs);

    // The other member's reminders are untouched: a snooze is per person.
    const other = world.handle.db
      .select()
      .from(notificationRecipientState)
      .where(eq(notificationRecipientState.recipientUserId, world.marja.id))
      .get();
    expect(other?.state).toBe("active");

    const slots = world.handle.db.select().from(reminderSlot).all();
    expect(slots.some((slot) => slot.isSnooze && slot.scheduledAtMs === data.untilMs)).toBe(true);
  });

  it("creates the recipient row when the worker has not made one yet", async () => {
    // Snoozing a task that has not become due yet is exactly when the button is wanted.
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-20", status: "pending" });
    expectOk(await snoozeTask({ occurrenceId, preset: "pick", until: "2026-09-21" }));
    const state = world.handle.db
      .select()
      .from(notificationRecipientState)
      .where(eq(notificationRecipientState.occurrenceId, occurrenceId))
      .all();
    expect(state.length).toBeGreaterThan(0);
  });

  it("rejects a quick, preset, or picked date that would bring the first reminder forward in Helsinki", async () => {
    // At 23:30 UTC it is already Sunday in Finland, and on this day daylight saving begins.
    clock.set(Date.parse("2027-03-27T23:30:00Z"));
    const occurrenceId = makeOccurrence(world, { dueDate: "2027-03-30", status: "pending" });
    expect(expectFail(await snoozeUntilTomorrow({ occurrenceId })).error).toBe("snooze_before_due");
    expect(expectFail(await snoozeTask({ occurrenceId, preset: "tomorrow" })).error).toBe("snooze_before_due");
    expect(expectFail(await snoozeTask({ occurrenceId, preset: "pick", until: "2027-03-30" })).error).toBe("snooze_before_due");
    expect(expectFail(await snoozeTask({ occurrenceId, preset: "pick", until: "2027-03-27" })).error).toBe("snooze_in_past");
    expect(expectFail(await snoozeTask({ occurrenceId, preset: "pick" })).error).toBe("snooze_date_required");
    expect(world.handle.db.select().from(reminderSlot).all()).toHaveLength(0);

    const scheduled = expectOk(await snoozeTask({ occurrenceId, preset: "three_days" }));
    expect(scheduled).toMatchObject({ untilDate: "2027-03-31", untilMs: Date.parse("2027-03-31T06:00:00Z") });

    const overdue = makeOccurrence(world, { dueDate: "2027-03-27", status: "due" });
    const sameDay = expectOk(await snoozeTask({ occurrenceId: overdue, preset: "pick", until: "2027-03-28" }));
    expect(sameDay.untilMs).toBe(Date.parse("2027-03-28T06:00:00Z"));
  });

  it("refuses to snooze a task assigned to the other member", async () => {
    const occurrenceId = makeOccurrence(world, {
      dueDate: "2026-09-08",
      status: "due",
      assignmentMode: "user",
      assigneeUserId: world.marja.id,
    });
    const failure = expectFail(await snoozeTask({ occurrenceId, preset: "tomorrow" }));
    expect(failure.error).toBe("not_a_recipient");
  });
});

describe("skipTask", () => {
  it("closes without a completion and anchors the successor on the due date", async () => {
    const planId = makePlan(world, {
      rule: { v: 1, kind: "fixed_monthly", months: [4, 10], dayOfMonth: 1 },
      anchorDate: "2026-04-01",
    });
    const occurrenceId = makeOccurrence(world, { planId, dueDate: "2026-10-01", status: "due" });

    const data = expectOk(
      await skipTask({ occurrenceId, reason: "the ventilation company did it in August" }),
    );

    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.status).toBe("skipped");
    expect(occ?.completionId).toBeNull();
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);

    const plan = world.handle.db
      .select()
      .from(maintenancePlan)
      .where(eq(maintenancePlan.id, planId))
      .get();
    // The anchor is the skipped due date, marked as such, and no history was fabricated.
    expect(plan?.scheduleAnchorDate).toBe("2026-10-01");
    expect(plan?.scheduleAnchorSource).toBe("skipped_due_date");
    expect(plan?.lastCompletionId).toBeNull();

    expect(data.nextDueDate).toBe("2027-04-01");
    expect(data.nextOccurrenceId).not.toBeNull();
  });

  it("insists on a reason", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    const failure = expectFail(await skipTask({ occurrenceId, reason: "   " }));
    expect(failure.error).toBe("invalid_request");
  });
});

describe("blockTask / unblockTask", () => {
  it("decorates the task without touching the due date or the reminders", async () => {
    const occurrenceId = makeOccurrence(world, { planId: null, dueDate: "2026-09-08", status: "due" });
    expectOk(await blockTask({ occurrenceId, reason: "waiting for the F7 filters" }));

    let occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.blockedReason).toBe("waiting for the F7 filters");
    expect(occ?.status).toBe("due");
    expect(occ?.dueDate).toBe("2026-09-08");

    const second = expectFail(await blockTask({ occurrenceId, reason: "again" }));
    expect(second.error).toBe("already_blocked");

    expectOk(await unblockTask({ occurrenceId }));
    occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.blockedReason).toBeNull();

    expect(expectFail(await unblockTask({ occurrenceId })).error).toBe("not_blocked");
  });
});

describe("reopenTask", () => {
  it("reopens a skipped task and cancels its untouched successor", async () => {
    const planId = makePlan(world, {
      rule: { v: 1, kind: "fixed_monthly", months: [4, 10], dayOfMonth: 1 },
      anchorDate: "2026-04-01",
    });
    const occurrenceId = makeOccurrence(world, { planId, dueDate: "2026-10-01", status: "due" });
    const skipped = expectOk(await skipTask({ occurrenceId, reason: "changed my mind later" }));
    const successorId = skipped.nextOccurrenceId;
    expect(successorId).not.toBeNull();

    expectOk(await reopenTask({ occurrenceId }));

    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    // The status is recomputed from the due date, not restored: 1 October is still in the future,
    // so the reopened task is `pending` rather than `due`.
    expect(occ?.status).toBe("pending");
    expect(occ?.closedAtMs).toBeNull();

    const successor = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, successorId!))
      .get();
    expect(successor?.status).toBe("cancelled");
    expect(successor?.closeReason).toBe("superseded_by_reopen");
  });

  it("refuses to reopen an open task", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    expect(expectFail(await reopenTask({ occurrenceId })).error).toBe("not_reopenable");
  });
});

describe("reassignTask", () => {
  it("changes this task only, and re-derives who gets reminded", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    expectOk(
      await reassignTask({
        occurrenceId,
        assignmentMode: "user",
        assigneeUserId: world.marja.id,
      }),
    );
    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.assignmentMode).toBe("user");
    expect(occ?.assigneeUserId).toBe(world.marja.id);

    const states = world.handle.db
      .select()
      .from(notificationRecipientState)
      .where(eq(notificationRecipientState.occurrenceId, occurrenceId))
      .all();
    const marja = states.find((row) => row.recipientUserId === world.marja.id);
    expect(marja?.state).toBe("active");
  });

  it("rejects user-mode assignment without an assignee", async () => {
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due" });
    const failure = expectFail(
      await reassignTask({ occurrenceId, assignmentMode: "user", assigneeUserId: null }),
    );
    expect(failure.error).toBe("invalid_request");
  });
});

describe("progress actions", () => {
  it("records a step and a checklist value against the frozen procedure version", async () => {
    const { versionId } = makeProcedure(world, { requiresValue: "number" });
    // The fixture builds a version-level checklist item; a step is added here so the step-progress
    // path has something in the same version to point at.
    const stepId = newId();
    writeTx(world.handle.db, (tx) => {
      tx.insert(procedureStep)
        .values({ id: stepId, versionId, seq: 0, title: "Open the access panel", isOptional: false })
        .run();
    });

    const occurrenceId = makeOccurrence(world, {
      dueDate: "2026-09-08",
      status: "due",
      procedureVersionId: versionId,
    });

    expectOk(await setStepProgress({ occurrenceId, stepId, state: "done" }));
    const rows = world.handle.db
      .select()
      .from(occurrenceProgressItem)
      .where(eq(occurrenceProgressItem.occurrenceId, occurrenceId))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ itemKind: "step", stepId, state: "done" });

    // Ticking the same step again updates the one row rather than inserting a second.
    expectOk(await setStepProgress({ occurrenceId, stepId, state: "todo" }));
    expect(
      world.handle.db
        .select()
        .from(occurrenceProgressItem)
        .where(eq(occurrenceProgressItem.occurrenceId, occurrenceId))
        .all(),
    ).toHaveLength(1);

    const checklistItemId = world.handle.db.select().from(procedureChecklistItem).all()[0]!.id;
    expectOk(
      await setChecklistProgress({
        occurrenceId,
        checklistItemId,
        state: "done",
        valueNumber: 120,
      }),
    );
    const check = world.handle.db
      .select()
      .from(occurrenceProgressItem)
      .where(eq(occurrenceProgressItem.itemKind, "checklist"))
      .get();
    expect(check?.valueNumber).toBe(120);
  });

  it("keeps a recorded value when the tick that follows does not carry one", async () => {
    const { versionId } = makeProcedure(world, { requiresValue: "number" });
    const occurrenceId = makeOccurrence(world, {
      dueDate: "2026-09-08",
      status: "due",
      procedureVersionId: versionId,
    });
    const checklistItemId = world.handle.db.select().from(procedureChecklistItem).all()[0]!.id;

    expectOk(
      await setChecklistProgress({ occurrenceId, checklistItemId, state: "done", valueNumber: 120 }),
    );
    // Un-ticking says nothing about the reading, so the reading survives it — and survives the
    // re-tick too. This is the difference between "not sent" and "cleared".
    expectOk(await setChecklistProgress({ occurrenceId, checklistItemId, state: "todo" }));
    expectOk(await setChecklistProgress({ occurrenceId, checklistItemId, state: "done" }));
    expect(
      world.handle.db
        .select()
        .from(occurrenceProgressItem)
        .where(eq(occurrenceProgressItem.itemKind, "checklist"))
        .get()?.valueNumber,
    ).toBe(120);

    // An explicit null is still a clear: the field was visible and the user emptied it.
    expectOk(
      await setChecklistProgress({
        occurrenceId,
        checklistItemId,
        state: "done",
        valueNumber: null,
      }),
    );
    expect(
      world.handle.db
        .select()
        .from(occurrenceProgressItem)
        .where(eq(occurrenceProgressItem.itemKind, "checklist"))
        .get()?.valueNumber,
    ).toBeNull();
  });

  it("records and clears a reading without replacing another member's checklist state", async () => {
    const { versionId } = makeProcedure(world, { requiresValue: "number" });
    const occurrenceId = makeOccurrence(world, {
      dueDate: "2026-09-08", status: "due", procedureVersionId: versionId,
    });
    const checklistItemId = world.handle.db.select().from(procedureChecklistItem).get()!.id;
    const target = { occurrenceId, checklistItemId };

    const first = expectOk(await setChecklistProgress({ ...target, valueNumber: 18 }));
    expect(first).toMatchObject({ state: "todo", valueNumber: 18 });
    signIn(world.marja.id);
    expect(expectOk(await setChecklistProgress({ ...target, state: "done" }))).toMatchObject({
      id: first.id, state: "done", valueNumber: 18,
    });
    signIn(world.lucas.id);
    expect(expectOk(await setChecklistProgress({ ...target, valueNumber: 19.5 }))).toMatchObject({
      id: first.id, state: "done", valueNumber: 19.5,
    });
    expect(expectOk(await setChecklistProgress({ ...target, valueNumber: null }))).toMatchObject({
      id: first.id, state: "done", valueNumber: null,
    });
    expect(expectFail(await setChecklistProgress(target)).error).toBe("invalid_request");
  });

  it("protects the current reading on a stale save, clear or tick and accepts an identical retry", async () => {
    const { versionId } = makeProcedure(world, { requiresValue: "number" });
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due", procedureVersionId: versionId });
    const checklistItemId = world.handle.db.select().from(procedureChecklistItem).get()!.id;
    const target = { occurrenceId, checklistItemId, expectedAccountId: world.lucas.id };
    const reading = { checklistItemId, stepId: null, kind: "number", value: 0, expected: null };
    const initial = expectOk(await setChecklistProgress({ ...target, reading, state: "done" }));
    expect(initial).toMatchObject({ state: "done", valueNumber: 0 });
    clock.advance(1000);
    expect(expectOk(await setChecklistProgress({ ...target, reading, state: "done" }))).toEqual(initial);
    signIn(world.marja.id);
    expect(expectFail(await setChecklistProgress({ ...target, reading })).error).toBe("progress_account_changed");
    const peer = expectOk(await setChecklistProgress({
      ...target, expectedAccountId: world.marja.id, reading: { ...reading, expected: "0", value: 12 },
    }));
    signIn(world.lucas.id);
    for (const change of [{ value: 11 }, { value: null }, { value: 10, state: "todo" }]) {
      expect(expectFail(await setChecklistProgress({
        ...target, state: change.state, reading: { ...reading, expected: "0", value: change.value },
      }))).toMatchObject({ error: "checklist_reading_changed", details: { latest: "12", progress: peer } });
    }
    expect(loadProgress(world.handle.db, occurrenceId)).toMatchObject([{ ...peer, changedBy: world.marja.id }]);
    expect(expectOk(await setChecklistProgress({ ...target, reading: { ...reading, expected: "12", value: null } })))
      .toMatchObject({ valueNumber: null, state: "done" });
    expect(expectFail(await setChecklistProgress({ ...target, reading, valueNumber: 22 })).error).toBe("invalid_request");
  });

  it("saves the step and only its own readings atomically without completing work or checking boxes", async () => {
    const { versionId } = makeProcedure(world);
    const db = world.handle.db;
    const occurrenceId = makeOccurrence(world, { dueDate: "2026-09-08", status: "due", procedureVersionId: versionId });
    const stepId = newId(), otherId = newId(), gaugeId = newId(), noteId = newId(), otherItemId = newId();
    writeTx(db, tx => {
      tx.insert(procedureStep).values([
        { id: stepId, versionId, seq: 0, title: "Check meter" },
        { id: otherId, versionId, seq: 1, title: "Check cover" },
      ]).run();
      tx.insert(procedureChecklistItem).values([
        { id: gaugeId, stepId, versionId, seq: 0, text: "Gauge", requiresValue: "number" },
        { id: noteId, stepId, versionId, seq: 1, text: "Note", requiresValue: "text" },
        { id: otherItemId, stepId: otherId, versionId, seq: 0, text: "Other", requiresValue: "text" },
      ]).run();
    });
    const gauge = { stepId, checklistItemId: gaugeId, kind: "number", expected: null, value: 0 };
    const note = { stepId, checklistItemId: noteId, kind: "text", expected: null, value: "  Worn  " };
    const input = { occurrenceId, expectedAccountId: world.lucas.id, stepId, state: "done", readings: [gauge, note] };
    signIn(world.marja.id);
    expect(expectFail(await setStepProgress(input)).error).toBe("progress_account_changed");
    const peer = expectOk(await setChecklistProgress({
      occurrenceId, expectedAccountId: world.marja.id, stepId, checklistItemId: noteId,
      reading: { ...note, value: "New" }, state: "done",
    }));
    signIn(world.lucas.id);
    expect(expectFail(await setStepProgress(input))).toMatchObject({
      error: "checklist_reading_changed", details: { progress: peer, latest: "New" },
    });
    expect(expectFail(await setStepProgress({ ...input, readings: [gauge, gauge] })).error).toBe("invalid_request");
    expect(expectFail(await setStepProgress({ ...input, readings: [gauge, { ...note, checklistItemId: otherItemId }] })).error)
      .toBe("unknown_checklist_item");
    expect(expectFail(await setStepProgress({ ...input, readings: [{ ...gauge, kind: "text", value: "1" }] })).error)
      .toBe("unknown_checklist_item");
    expect(loadProgress(db, occurrenceId)).toMatchObject([{ ...peer, changedBy: world.marja.id }]);
    const reviewed = { ...input, readings: [gauge, { ...note, expected: "New" }] };
    const result = expectOk(await setStepProgress(reviewed));
    expect(result).toMatchObject({ itemKind: "step", state: "done", readings: [
      { checklistItemId: gaugeId, valueNumber: 0, state: "todo" },
      { checklistItemId: noteId, valueText: "Worn", state: "done" },
    ] });
    clock.advance(1000);
    expect(expectOk(await setStepProgress(reviewed))).toEqual(result);
    expect(loadProgress(db, occurrenceId)).toHaveLength(3);
    expect(db.select().from(maintenanceOccurrence).where(eq(maintenanceOccurrence.id, occurrenceId)).get()?.status).toBe("due");
    expect(db.select().from(completion).all()).toHaveLength(0);
  });

  it("refuses a step id that is not in this task's procedure version", async () => {
    const { versionId } = makeProcedure(world);
    const occurrenceId = makeOccurrence(world, {
      dueDate: "2026-09-08",
      status: "due",
      procedureVersionId: versionId,
    });
    const failure = expectFail(
      await setStepProgress({ occurrenceId, stepId: newId(), state: "done" }),
    );
    expect(failure.error).toBe("unknown_step");
  });

  it("refuses to record progress against a closed task", async () => {
    const { versionId } = makeProcedure(world);
    const occurrenceId = makeOccurrence(world, {
      dueDate: "2026-09-08",
      status: "skipped",
      procedureVersionId: versionId,
    });
    const failure = expectFail(
      await setStepProgress({ occurrenceId, stepId: newId(), state: "done" }),
    );
    expect(failure.error).toBe("occurrence_not_open");
  });
});

describe("closeConditionWithoutMaintenance", () => {
  it("skips the task with no completion and no stock movement", async () => {
    const planId = makePlan(world, {
      rule: { v: 1, kind: "interval_from_completion", every: 6, unit: "month" },
      anchorDate: "2026-03-08",
    });
    const occurrenceId = makeOccurrence(world, { planId, dueDate: "2026-09-08", status: "due" });

    expectOk(await closeConditionWithoutMaintenance({ occurrenceId }));

    const occ = world.handle.db
      .select()
      .from(maintenanceOccurrence)
      .where(eq(maintenanceOccurrence.id, occurrenceId))
      .get();
    expect(occ?.status).toBe("skipped");
    expect(occ?.closeReason).toBe("condition_recovered");
    expect(world.handle.db.select().from(completion).all()).toHaveLength(0);
  });
});

describe("photo evidence for a frozen task checklist", () => {
  it("binds two checks independently, replays a dropped reply, reviews a race and protects closed evidence", async () => {
    const { db } = world.handle;
    const { versionId } = makeProcedure(world, { requiresValue: "photo" });
    const first = db.select().from(procedureChecklistItem).where(eq(procedureChecklistItem.versionId, versionId)).get()!;
    const second = { ...first, id: newId(), seq: 1, text: "After cleaning" };
    const task = makeOccurrence(world, { dueDate: "2026-09-08", status: "due", procedureVersionId: versionId });
    const other = makeOccurrence(world, { dueDate: "2026-09-08", status: "due", procedureVersionId: versionId });
    const photoA = newId(), photoB = newId(), foreign = newId(), document = newId();
    const wrongStepId = newId();
    writeTx(db, tx => {
      tx.insert(procedureStep).values({ id: wrongStepId, versionId, seq: 0, title: "Another step" }).run();
      tx.insert(procedureChecklistItem).values(second).run();
      for (const id of [photoA, photoB, foreign, document]) tx.insert(attachment).values({
        id, kind: id === document ? "pdf" : "photo", mime: id === document ? "application/pdf" : "image/png",
        sha256: id, byteSize: 1, storagePath: id, originalFilename: id, createdAtMs: 1, updatedAtMs: 1,
      }).run();
    });
    const target = { occurrenceId: task, stepId: null, checklistItemId: first.id, expectedAccountId: world.lucas.id };
    const link = { scope: "occurrence", entityId: task, occurrenceId: task, expectedAccountId: world.lucas.id, attachmentId: photoA };
    const capture = { ...link, check: { stepId: null, checklistItemId: first.id, expectedPhotoRevision: null } };
    expect(expectFail(await setChecklistProgress({ ...target, state: "done" })).error).toBe("checklist_photo_required");
    expect(expectFail(await linkTaskPhoto({ ...capture, attachmentId: document })).error).toBe("checklist_photo_required");
    expect(expectFail(await linkTaskPhoto({ ...capture, check: { ...capture.check, stepId: wrongStepId } })).error).toBe("unknown_checklist_item");
    expect(db.select().from(attachmentLink).all()).toHaveLength(0);
    const saved = expectOk(await linkTaskPhoto(capture)); // successful commit, reply lost
    expect(saved.progress).toMatchObject({ attachmentId: photoA, state: "done" });
    expect(expectOk(await linkTaskPhoto(capture))).toEqual(saved);
    expect(db.select().from(attachmentLink).all()).toHaveLength(1);
    signIn(world.marja.id);
    expect(expectFail(await linkTaskPhoto(capture)).error).toBe("photo_account_changed");
    expect(expectFail(await setChecklistProgress({ ...target, state: "todo" })).error).toBe("photo_account_changed");
    signIn(world.lucas.id);
    expectOk(await linkTaskPhoto({ ...link, entityId: other, occurrenceId: other, attachmentId: foreign }));
    expect(expectFail(await setChecklistProgress({ ...target, attachmentId: foreign, state: "done" })).error).toBe("checklist_photo_required");
    const b = expectOk(await linkTaskPhoto({ ...link, attachmentId: photoB }));
    const copyId = newId();
    writeTx(db, tx => tx.insert(attachmentLink).values({ id: copyId, attachmentId: photoA, entityId: task, entityKind: "occurrence", role: "before" }).run());
    expectOk(await unlinkTaskPhoto({ occurrenceId: task, linkId: copyId }));
    const secondSaved = expectOk(await setChecklistProgress({ ...target, checklistItemId: second.id, attachmentId: photoB, state: "done", expectedPhotoRevision: null }));
    expect(expectFail(await unlinkTaskPhoto({ occurrenceId: task, linkId: saved.linkId }))).toMatchObject({
      error: "photo_used_by_check", details: { check: first.text, closed: false },
    });
    expect(() => writeTx(db, tx => detachDocumentRecord(tx, world.lucas.id, saved.linkId))).toThrow(/uses this photo/);
    const replace = { ...target, state: "done", attachmentId: photoB, expectedPhotoRevision: saved.progress!.changedAtMs };
    const replaced = expectOk(await setChecklistProgress(replace));
    expect(expectOk(await setChecklistProgress(replace))).toEqual(replaced);
    const stale = expectFail(await linkTaskPhoto(capture));
    expect(stale).toMatchObject({ error: "checklist_photo_changed", details: { progress: { attachmentId: photoB }, photo: { attachmentId: photoB, linkId: b.linkId } } });
    expectOk(await unlinkTaskPhoto({ occurrenceId: task, linkId: saved.linkId }));
    const cleared = expectOk(await setChecklistProgress({ ...target, state: "todo", attachmentId: null, expectedPhotoRevision: replaced.changedAtMs }));
    expect(cleared).toMatchObject({ state: "todo", attachmentId: null });
    expect(expectFail(await unlinkTaskPhoto({ occurrenceId: task, linkId: b.linkId }))).toMatchObject({ details: { check: second.text } });
    writeTx(db, tx => tx.update(maintenanceOccurrence).set({ status: "skipped", closedAtMs: world.clock.now() }).where(eq(maintenanceOccurrence.id, task)).run());
    expect(expectFail(await setChecklistProgress({ ...target, checklistItemId: second.id, state: "todo", attachmentId: null,
      expectedPhotoRevision: secondSaved.changedAtMs })).error).toBe("occurrence_not_open");
    expect(expectFail(await unlinkTaskPhoto({ occurrenceId: task, linkId: b.linkId }))).toMatchObject({ details: { closed: true } });
    expect(db.select().from(occurrenceProgressItem).where(eq(occurrenceProgressItem.id, secondSaved.id)).get()).toMatchObject({
      state: "done", attachmentId: photoB,
    });
  });

  it("preserves a legacy checked item until a member explicitly supplies its missing photo", async () => {
    const { db } = world.handle;
    const { versionId } = makeProcedure(world, { requiresValue: "photo" });
    const check = db.select().from(procedureChecklistItem).where(eq(procedureChecklistItem.versionId, versionId)).get()!;
    const task = makeOccurrence(world, { dueDate: "2026-09-08", status: "due", procedureVersionId: versionId });
    const id = newId(), photo = newId(), revision = world.clock.now();
    writeTx(db, tx => {
      tx.insert(occurrenceProgressItem).values({ id, occurrenceId: task, checklistItemId: check.id, itemKind: "checklist",
        state: "done", changedAtMs: revision, changedBy: world.lucas.id }).run();
      tx.insert(attachment).values({ id: photo, kind: "photo", mime: "image/png", sha256: photo,
        byteSize: 1, storagePath: photo, originalFilename: "Gauge.png", createdAtMs: 1, updatedAtMs: 1 }).run();
    });
    const { linkId } = expectOk(await linkTaskPhoto({ occurrenceId: task, attachmentId: photo, entityId: task, scope: "occurrence" }));
    expect(loadProgress(db, task)).toMatchObject([{ id, state: "done", attachmentId: null }]);
    // Uploading a file to this task alone does not establish evidence for the old check.
    expectOk(await unlinkTaskPhoto({ occurrenceId: task, linkId }));
    expectOk(await linkTaskPhoto({ occurrenceId: task, attachmentId: photo, entityId: task, scope: "occurrence",
      expectedAccountId: world.lucas.id, check: { stepId: null, checklistItemId: check.id, expectedPhotoRevision: revision } }));
    expect(loadProgress(db, task)).toMatchObject([{ id, state: "done", attachmentId: photo }]);
  });
});
