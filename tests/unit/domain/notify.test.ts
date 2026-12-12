/**
 * §9 P0 items 51–63, 67, 68 — the notification engine's scheduling half.
 *
 * Every test drives the shipped schema (in-memory SQLite built by the real migrations) with an
 * injected fake clock and an injected `sender`, so "Home Assistant is down" is a boolean rather
 * than a network condition. The invariants under test are the ones an outage would otherwise
 * break: one send per (occurrence, recipient) per slot, the weekly rhythm anchored to the due
 * date, and a clear that survives the transport being unavailable.
 *
 * Household defaults in play (`src/db/schema/household.ts`): tz `Europe/Helsinki`, delivery
 * `09:00` (= `07:00Z` in winter), interval 7 days, send window `08:00`–`21:30`, grace 30 min,
 * catch-up gap 120 min, digest threshold 3.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { asset } from "@/db/schema/assets";
import { attachment, attachmentLink } from "@/db/schema/attachments";
import { completion, maintenanceOccurrence, maintenancePlan, planFileCitation } from "@/db/schema/maintenance";
import { haNotifyCommand, notificationRecipientState, reminderSlot } from "@/db/schema/notifications";
import { userNotifyDevice } from "@/db/schema/household";
import { appAlert, stockTransaction } from "@/db/schema/inventory";
import { CLAIM_TTL_MS } from "@/domain/notify/tick";
import { BACKOFF_MS, MAX_ATTEMPTS, SUPERSEDED_COMMAND } from "@/domain/notify/outbox";
import { DEFAULT_LEASE_TTL_MS, LEASE_OUTBOX_DRAIN, acquireLease } from "@/domain/notify/lease";
import { digestTagFor, enqueueClearCommands, ensureRecipientStates, tagFor } from "@/domain/notify/recipients";
import { loadOccurrence, markCompleted, postpone, snooze } from "@/domain/occurrence";
import { instantOf, localTimeOf } from "@/domain/time";
import type { RecurrenceRule } from "@/domain/recurrence";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../../helpers/clock";
import { makeAsset, makeCompletion, makeDevice, makeOccurrence, makePlan, makeWorld, type TestWorld } from "./fixtures";
import {
  alerts,
  at,
  attemptsOf,
  clearCommands,
  commands,
  drain,
  fakeHaSender,
  notifiedEvents,
  notifyCommands,
  openSlot,
  payloadOf,
  slotsOf,
  stateOf,
  statesOf,
  tick,
  tickAndDrain,
} from "./notify-helpers";

const TZ = "Europe/Helsinki";
const SIX_MONTHS: RecurrenceRule = { v: 1, kind: "interval_from_completion", every: 6, unit: "month" };

/** `t(n)` for a due date of 2027-01-04 with the default 7-day interval and 09:00 delivery. */
const T = [
  at("2027-01-04T07:00:00Z"),
  at("2027-01-11T07:00:00Z"),
  at("2027-01-18T07:00:00Z"),
  at("2027-01-25T07:00:00Z"),
  at("2027-02-01T07:00:00Z"),
  at("2027-02-08T07:00:00Z"),
];

let world: TestWorld | null = null;

function open(startIso: string): TestWorld {
  world = makeWorld(startIso);
  return world;
}

afterEach(() => {
  world?.close();
  world = null;
});

/** A shared-assignment occurrence due 2027-01-04, with a phone for each user. */
function sharedTask(w: TestWorld): { planId: string; occId: string } {
  makeDevice(w, w.lucas.id, { label: "lucas-phone" });
  makeDevice(w, w.marja.id, { label: "marja-phone" });
  const planId = makePlan(w, { rule: SIX_MONTHS, anchorDate: "2026-07-04" });
  const occId = makeOccurrence(w, { planId, dueDate: "2027-01-04" });
  return { planId, occId };
}

/** The same, assigned to Lucas alone — one recipient makes a cadence assertion unambiguous. */
function soloTask(w: TestWorld, dueDate = "2027-01-04"): { planId: string; occId: string } {
  makeDevice(w, w.lucas.id, { label: "lucas-solo-phone" });
  const planId = makePlan(w, {
    rule: SIX_MONTHS,
    anchorDate: "2026-07-04",
    assignmentMode: "user",
    assigneeUserId: w.lucas.id,
  });
  const occId = makeOccurrence(w, {
    planId,
    dueDate,
    assignmentMode: "user",
    assigneeUserId: w.lucas.id,
  });
  return { planId, occId };
}

function allSlots(w: TestWorld) {
  return w.handle.db.select().from(reminderSlot).all();
}

function complete(w: TestWorld, occurrenceId: string, completedLocalDate = "2027-01-04"): void {
  const completionId = makeCompletion(w, { occurrenceId, completedLocalDate });
  writeTx(w.handle.db, (tx) => markCompleted(tx, w.ctx, {
    occurrenceId,
    completionId,
    completedLocalDate,
    completedAtMs: w.clock.now(),
  }));
}

describe("the due-date notification", () => {
  // 51
  it("fires once at delivery time with slot_index 0, and never in advance", async () => {
    const w = open("2027-01-01T07:00:00Z");
    const { occId } = sharedTask(w);
    const sender = fakeHaSender();

    // Every hour from three days out up to one minute before 09:00 on the due date.
    for (let now = at("2027-01-01T07:00:00Z"); now < T[0]!; now += HOUR_MS) {
      w.clock.set(now);
      await tickAndDrain(w, sender);
      expect(loadOccurrence(w.handle.db, occId).status).toBe("pending");
      // The recipient states exist from the first tick; a *slot* is what would notify, and there
      // is no advance reminder in this design at all.
      expect(allSlots(w)).toHaveLength(0);
      expect(commands(w)).toHaveLength(0);
    }
    expect(statesOf(w, occId)).toHaveLength(2);

    w.clock.set(T[0]!);
    const first = tick(w);
    expect(first.becameDue).toEqual([occId]);
    expect(first.slotsCreated).toBe(2);
    expect(first.commandsQueued).toBe(2);

    for (const state of statesOf(w, occId)) {
      const slots = slotsOf(w, state.id);
      expect(slots).toHaveLength(1);
      expect(slots[0]!.slotIndex).toBe(0);
      expect(slots[0]!.scheduledAtMs).toBe(T[0]);
      expect(slots[0]!.consolidatedCount).toBe(1);
    }

    const drained = await drain(w, sender);
    expect(drained.sent).toBe(2);
    expect(sender.calls).toHaveLength(2);
    expect(notifyCommands(w).map((c) => payloadOf(c).message)).toEqual(["Due today", "Due today"]);

    // The successor slot is a week out; ticking through the rest of the day adds nothing.
    for (let i = 0; i < 12; i += 1) {
      w.clock.advance(HOUR_MS);
      await tickAndDrain(w, sender);
    }
    expect(sender.calls).toHaveLength(2);
    for (const state of statesOf(w, occId)) {
      expect(state.nextSlotIndex).toBe(1);
      expect(openSlot(w, state.id)?.scheduledAtMs).toBe(T[1]);
    }
  });

  // 52
  it("produces one recipient state, tag and command per recipient", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = sharedTask(w); // one phone each, so one command per recipient
    const soloPlanId = makePlan(w, {
      rule: SIX_MONTHS,
      anchorDate: "2026-07-04",
      assignmentMode: "user",
      assigneeUserId: w.lucas.id,
    });
    const soloOccId = makeOccurrence(w, {
      planId: soloPlanId,
      title: "Test the smoke alarm",
      dueDate: "2027-01-04",
      assignmentMode: "user",
      assigneeUserId: w.lucas.id,
    });
    const sender = fakeHaSender();
    await tickAndDrain(w, sender);

    const shared = statesOf(w, occId);
    expect(shared).toHaveLength(2);
    expect(new Set(shared.map((s) => s.tag))).toEqual(
      new Set([tagFor(occId, w.lucas.id), tagFor(occId, w.marja.id)]),
    );
    const sharedCommands = notifyCommands(w).filter((c) => c.tag.includes(occId));
    expect(sharedCommands).toHaveLength(2);
    expect(new Set(sharedCommands.map((c) => c.notifyService)).size).toBe(2);

    const soloStates = statesOf(w, soloOccId);
    expect(soloStates).toHaveLength(1);
    expect(soloStates[0]!.recipientUserId).toBe(w.lucas.id);
    const soloCommands = notifyCommands(w).filter((c) => c.tag.includes(soloOccId));
    expect(soloCommands).toHaveLength(1);
    expect(payloadOf(soloCommands[0]!).data.action_data!.recipientUserId).toBe(w.lucas.id);
  });
});

describe("snoozing before the due date", () => {
  it("sends nothing before the first due date and preserves each Finnish household member's reminder", async () => {
    const w = open("2027-03-26T07:00:00Z");
    makeDevice(w, w.lucas.id);
    makeDevice(w, w.marja.id);
    const occId = makeOccurrence(w, { dueDate: "2027-03-28" });
    const sender = fakeHaSender();
    tick(w); // Materialize the recipients before the task is due.
    const short = instantOf("2027-03-27", "09:00", TZ);
    const later = instantOf("2027-03-29", "09:00", TZ);
    expect(writeTx(w.handle.db, (tx) => snooze(tx, w.ctx, occId, w.lucas.id, short))).toBe(false);
    expect(openSlot(w, stateOf(w, occId, w.lucas.id).id)).toBeUndefined();

    w.clock.set(short);
    await tickAndDrain(w, sender);
    expect(sender.calls).toHaveLength(0);
    expect(writeTx(w.handle.db, (tx) => snooze(tx, w.ctx, occId, w.lucas.id, later))).toBe(true);

    const due = Date.parse("2027-03-28T06:00:00Z"); // 09:00 local after the DST change.
    w.clock.set(due - MINUTE_MS);
    await tickAndDrain(w, sender);
    expect(loadOccurrence(w.handle.db, occId).status).toBe("pending");
    expect(sender.calls).toHaveLength(0);

    w.clock.set(due);
    await tickAndDrain(w, sender);
    expect(sender.calls.map((command) => command.tag)).toEqual([tagFor(occId, w.marja.id)]);
    expect(stateOf(w, occId, w.lucas.id).snoozedUntilMs).toBe(later);

    w.clock.set(later);
    await tickAndDrain(w, sender);
    expect(sender.calls.map((command) => command.tag)).toEqual([tagFor(occId, w.marja.id), tagFor(occId, w.lucas.id)]);
    expect(stateOf(w, occId, w.lucas.id).snoozedUntilMs).toBeNull();
    expect(notifiedEvents(w, occId).map((event) => event.slotIndex)).toEqual([0, 0]);
  });

  it.each(["claimed", "pending"] as const)("repairs a legacy %s slot and honors quiet hours during catch-up", async (slotState) => {
    const w = open("2027-03-26T07:00:00Z");
    const notifyService = "notify.mobile_app_legacy_fixture";
    makeDevice(w, w.lucas.id, { notifyService });
    makeDevice(w, w.marja.id);
    const occId = makeOccurrence(w, { dueDate: "2027-03-28" });
    tick(w);
    const recipient = stateOf(w, occId, w.lucas.id);
    const sibling = stateOf(w, occId, w.marja.id);
    const oldSlot = newId();
    const oldCommand = newId();
    const early = instantOf("2027-03-27", "09:00", TZ);
    const quiet = instantOf("2027-03-29", "03:00", TZ);
    writeTx(w.handle.db, (tx) => {
      tx.update(notificationRecipientState).set({ state: "snoozed", snoozedUntilMs: early })
        .where(eq(notificationRecipientState.id, recipient.id)).run();
      tx.insert(reminderSlot).values({
        id: oldSlot, recipientStateId: recipient.id, slotIndex: 0, nonce: "legacy-fixture-nonce",
        scheduledAtMs: early, scheduledLocalDate: "2027-03-27", state: slotState, isSnooze: true,
        claimExpiresAtMs: slotState === "claimed" ? quiet + CLAIM_TTL_MS : null, createdAtMs: w.clock.now(),
      }).run();
      tx.insert(haNotifyCommand).values({
        id: oldCommand, kind: "notify", notifyService, payloadJson: "{}", tag: recipient.tag, slotId: oldSlot,
        recipientStateId: recipient.id, dedupeKey: `notify:${oldSlot}:${notifyService}`,
        state: "abandoned", lastError: SUPERSEDED_COMMAND, createdAtMs: early,
      }).run();
    });

    const sender = fakeHaSender();
    w.clock.set(quiet);
    const held = await tickAndDrain(w, sender);
    expect(held.tick.inCatchUp).toBe(true);
    expect(held.tick.slotsHeld).toBe(2);
    expect(sender.calls).toHaveLength(0);
    expect(stateOf(w, occId, w.lucas.id)).toMatchObject({ state: "active", snoozedUntilMs: null, nextSlotIndex: 0 });
    expect(stateOf(w, occId, w.marja.id)).toEqual(sibling);
    expect(slotsOf(w, recipient.id).find((slot) => slot.id === oldSlot)).toMatchObject({
      state: "cancelled", cancelReason: "snooze_before_due",
    });

    w.clock.set(instantOf("2027-03-29", "08:00", TZ));
    await tickAndDrain(w, sender);
    await tickAndDrain(w, sender);
    expect(sender.calls).toHaveLength(2);
    expect(new Set(sender.calls.map((command) => command.tag))).toEqual(new Set([recipient.tag, sibling.tag]));
    expect(sender.calls.every((command) => command.id !== oldCommand && command.slotId !== oldSlot)).toBe(true);
    expect(notifiedEvents(w, occId).map((event) => event.slotIndex)).toEqual([0, 0]);
  });
});

describe("weekly cadence", () => {
  // 53
  it("sends at due, +7, +14 and +21 days, each at 09:00 local and each exactly once", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = soloTask(w);
    const sender = fakeHaSender();
    const state = () => stateOf(w, occId, w.lucas.id);

    for (let n = 0; n <= 3; n += 1) {
      w.clock.set(T[n]!);
      await tickAndDrain(w, sender);
      expect(sender.calls).toHaveLength(n + 1);
      expect(state().lastSentSlotIndex).toBe(n);
      expect(state().nextSlotIndex).toBe(n + 1);
      expect(openSlot(w, state().id)?.scheduledAtMs).toBe(T[n + 1]);
    }

    const sent = slotsOf(w, state().id).filter((s) => s.state === "sent");
    expect(sent.map((s) => s.slotIndex)).toEqual([0, 1, 2, 3]);
    for (const slot of slotsOf(w, state().id)) {
      expect(localTimeOf(slot.scheduledAtMs, TZ)).toBe("09:00");
    }
    expect(notifiedEvents(w, occId).map((e) => e.slotIndex)).toEqual([0, 1, 2, 3]);

    // A whole day of minute-by-minute ticks between two slots must add nothing.
    w.clock.set(at("2027-01-26T07:00:00Z"));
    for (let i = 0; i < 1440; i += 1) {
      w.clock.advance(MINUTE_MS);
      tick(w);
    }
    await drain(w, sender);
    expect(sender.calls).toHaveLength(4);
    expect(notifyCommands(w)).toHaveLength(4);
    expect(openSlot(w, state().id)?.slotIndex).toBe(4);
  });

  // 63
  it("keeps one identical tag across slot_index 0..5", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = soloTask(w);
    const sender = fakeHaSender();

    for (const scheduled of T) {
      w.clock.set(scheduled);
      await tickAndDrain(w, sender);
    }

    const state = stateOf(w, occId, w.lucas.id);
    expect(slotsOf(w, state.id).filter((s) => s.state === "sent").map((s) => s.slotIndex)).toEqual([
      0, 1, 2, 3, 4, 5,
    ]);
    const tags = new Set(notifyCommands(w).map((c) => c.tag));
    expect(tags).toEqual(new Set([tagFor(occId, w.lucas.id)]));
    expect(new Set(notifyCommands(w).map((c) => payloadOf(c).data.tag))).toEqual(tags);
    // Each slot still carries its own nonce — the tag is stable, the nonce is not.
    const nonces = slotsOf(w, state.id).map((s) => s.nonce);
    expect(new Set(nonces).size).toBe(nonces.length);
  });
});

describe("clearing", () => {
  // 54
  it("clears both recipients on completion and never sends again", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = sharedTask(w);
    const sender = fakeHaSender();
    await tickAndDrain(w, sender);
    w.clock.set(T[1]!);
    await tickAndDrain(w, sender);
    expect(sender.calls).toHaveLength(4);

    // Day 10 after the due date.
    w.clock.set(at("2027-01-14T10:00:00Z"));
    const completionId = makeCompletion(w, {
      occurrenceId: occId,
      completedLocalDate: "2027-01-14",
    });
    writeTx(w.handle.db, (t) =>
      markCompleted(t, w.ctx, {
        occurrenceId: occId,
        completionId,
        completedLocalDate: "2027-01-14",
        completedAtMs: w.clock.now(),
      }),
    );

    for (const state of statesOf(w, occId)) {
      expect(state.state).toBe("cleared");
      expect(state.clearReason).toBe("completed");
      expect(state.clearedAtMs).toBe(w.clock.now());
      expect(openSlot(w, state.id)).toBeUndefined();
      expect(slotsOf(w, state.id).some((s) => s.state === "cancelled")).toBe(true);
    }

    const clears = clearCommands(w);
    expect(clears).toHaveLength(2);
    expect(new Set(clears.map((c) => c.tag))).toEqual(
      new Set([tagFor(occId, w.lucas.id), tagFor(occId, w.marja.id)]),
    );
    expect(new Set(clears.map((c) => JSON.parse(c.payloadJson).message))).toEqual(
      new Set(["clear_notification"]),
    );

    const before = notifyCommands(w).length;
    for (let day = 0; day < 100; day += 1) {
      w.clock.advance(DAY_MS);
      await tickAndDrain(w, sender);
    }
    // The successor occurrence may legitimately notify later; this occurrence never does again.
    const forThisTask = notifyCommands(w).filter((c) => c.tag.includes(occId));
    expect(forThisTask).toHaveLength(before);
    expect(clearCommands(w).every((c) => c.state === "sent")).toBe(true);
  });
});

describe("restart catch-up", () => {
  // 55 — the §4.5 worked example, asserted field by field.
  it("consolidates a month of missed reminders into one send anchored to the due date", async () => {
    const w = open("2027-01-02T10:00:00Z");
    const { occId } = sharedTask(w);
    const sender = fakeHaSender();

    // A healthy tick before the outage, so the heartbeat gap is measurable afterwards.
    const healthy = tick(w);
    expect(healthy.ran).toBe(true);
    expect(healthy.inCatchUp).toBe(false);
    expect(allSlots(w)).toHaveLength(0);

    // Mac mini offline 2027-01-03 → 2027-02-03 12:00 local (= 10:00Z).
    w.clock.set(at("2027-02-03T10:00:00Z"));
    const restart = tick(w);
    expect(restart.inCatchUp).toBe(true);
    expect(restart.outageMs).toBe(at("2027-02-03T10:00:00Z") - at("2027-01-02T10:00:00Z"));
    expect(restart.becameDue).toEqual([occId]);
    expect(restart.slotsFastForwarded).toBe(2);
    expect(restart.slotsHeld).toBe(0);
    expect(restart.digestsSent).toBe(0);
    expect(restart.commandsQueued).toBe(2);

    for (const state of statesOf(w, occId)) {
      expect(state.anchorDate).toBe("2027-01-04"); // the anchor never moved
      const slots = slotsOf(w, state.id);
      expect(slots).toHaveLength(1);
      const slot = slots[0]!;
      expect(slot.slotIndex).toBe(4);
      expect(slot.consolidatedFromIndex).toBe(0);
      expect(slot.consolidatedCount).toBe(5);
      expect(slot.scheduledAtMs).toBe(T[4]);
      expect(slot.scheduledLocalDate).toBe("2027-02-01");
    }

    const drained = await drain(w, sender);
    expect(drained.sent).toBe(2);
    expect(drained.slotsSent).toBe(2);
    // Exactly one notification per recipient — never a replay of the four missed weeks.
    expect(sender.calls).toHaveLength(2);
    expect(new Set(notifyCommands(w).map((c) => payloadOf(c).message))).toEqual(
      new Set(["Overdue since 4 Jan · 5 reminders while offline"]),
    );

    for (const state of statesOf(w, occId)) {
      expect(state.lastSentSlotIndex).toBe(4);
      expect(state.nextSlotIndex).toBe(5);
      const next = openSlot(w, state.id)!;
      expect(next.slotIndex).toBe(5);
      expect(next.scheduledAtMs).toBe(T[5]); // 2027-02-08T07:00Z, still anchored to 4 Jan
      expect(next.scheduledLocalDate).toBe("2027-02-08");
      expect(next.consolidatedCount).toBe(1);
    }
    const events = notifiedEvents(w, occId);
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.slotIndex).toBe(4);
      expect(event.consolidatedCount).toBe(5);
      expect(event.consolidatedFromIndex).toBe(0);
      expect(event.via).toBe("push");
    }
  });

  // 56
  it("holds a late slot outside the send window and sends once when it opens", async () => {
    const w = open("2027-01-03T10:00:00Z");
    const { occId } = soloTask(w);
    const sender = fakeHaSender();
    tick(w); // heartbeat before the outage

    // Restart at 03:00 local on 11 January — inside nobody's idea of a reasonable push.
    w.clock.set(at("2027-01-11T01:00:00Z"));
    const held = tick(w);
    expect(held.becameDue).toEqual([occId]);
    expect(held.slotsHeld).toBe(1);
    expect(held.commandsQueued).toBe(0);
    const state = stateOf(w, occId, w.lucas.id);
    expect(openSlot(w, state.id)!.heldUntilMs).toBe(instantOf("2027-01-11", "08:00", TZ));
    await drain(w, sender);
    expect(sender.calls).toHaveLength(0);

    // 08:00 local: the window opens.
    w.clock.set(instantOf("2027-01-11", "08:00", TZ));
    const sent = tick(w);
    expect(sent.slotsHeld).toBe(0);
    expect(sent.commandsQueued).toBe(1);
    await drain(w, sender);
    expect(sender.calls).toHaveLength(1);
    const fired = slotsOf(w, state.id).find((s) => s.state === "sent")!;
    expect(fired.slotIndex).toBe(0);
    expect(notifyCommands(w)).toHaveLength(1);
  });

  // 57
  it.each([
    { format: "current", message: "1 task is overdue" },
    { format: "legacy", message: "Review your overdue maintenance tasks" },
  ])("rechecks tasks still due before sending a $format digest", async ({ format, message }) => {
    const w = open("2027-01-01T10:00:00Z");
    makeDevice(w, w.lucas.id, { label: "lucas-phone" });
    const sender = fakeHaSender();
    const occIds: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const planId = makePlan(w, {
        title: `Task ${i}`,
        rule: SIX_MONTHS,
        anchorDate: "2026-07-04",
        assignmentMode: "user",
        assigneeUserId: w.lucas.id,
      });
      occIds.push(
        makeOccurrence(w, {
          planId,
          title: `Task ${i}`,
          dueDate: "2027-01-04",
          assignmentMode: "user",
          assigneeUserId: w.lucas.id,
        }),
      );
    }
    tick(w); // heartbeat before the outage

    w.clock.set(at("2027-01-05T10:00:00Z")); // 12:00 local, a day late, after an outage
    const result = tick(w);
    expect(result.inCatchUp).toBe(true);
    expect(result.digestsSent).toBe(1);
    expect(result.commandsQueued).toBe(1);

    const queued = notifyCommands(w);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.tag).toBe(digestTagFor(w.lucas.id));
    expect(queued[0]!.slotId).toBeNull();
    expect(JSON.parse(queued[0]!.payloadJson).message).toBe("6 tasks are overdue");
    // No per-task pushes at all.
    expect(queued.filter((c) => c.slotId !== null)).toHaveLength(0);

    for (const occId of occIds) {
      const state = stateOf(w, occId, w.lucas.id);
      const slots = slotsOf(w, state.id);
      expect(slots.find((s) => s.slotIndex === 0)!.state).toBe("sent");
      expect(openSlot(w, state.id)!.scheduledAtMs).toBe(T[1]); // the rhythm continues
      const events = notifiedEvents(w, occId);
      expect(events).toHaveLength(1);
      expect(events[0]!.via).toBe("digest");
    }

    sender.connected = false;
    await drain(w, sender);
    if (format === "legacy") {
      const { digestSlotIds, ...legacyPayload } = JSON.parse(queued[0]!.payloadJson);
      expect(digestSlotIds).toHaveLength(6);
      writeTx(w.handle.db, (tx) => tx.update(haNotifyCommand)
        .set({ payloadJson: JSON.stringify(legacyPayload) })
        .where(eq(haNotifyCommand.id, queued[0]!.id))
        .run());
    }
    for (const occId of occIds.slice(0, 5)) complete(w, occId, "2027-01-05");
    w.clock.advance(BACKOFF_MS[0]);
    sender.connected = true;
    await drain(w, sender);
    const digest = sender.calls.find((command) => command.tag === digestTagFor(w.lucas.id));
    expect(digest).toBeDefined();
    expect(JSON.parse(digest!.payloadJson)).toMatchObject({ message });
    expect(JSON.parse(digest!.payloadJson)).not.toHaveProperty("digestSlotIds");
    expect(payloadOf(digest!).data.url).toMatch(/\/today\?scope=mine$/);
    expect(payloadOf(digest!).data.actions[0]?.uri).toBe(payloadOf(digest!).data.url);
  });
});

describe("two workers", () => {
  // 58
  it("lets only the lease holder schedule, and only the fence holder finalise", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = sharedTask(w);

    const first = tick(w, "w1");
    expect(first.ran).toBe(true);
    expect(first.fence).toBe(1);
    expect(first.commandsQueued).toBe(2);

    // The sibling worker's whole tick is a no-op while the lease is live.
    const loser = tick(w, "w2");
    expect(loser.ran).toBe(false);
    expect(loser.fence).toBeNull();
    expect(loser.commandsQueued).toBe(0);

    // Exactly one command per (slot, device): the dedupe key is the structural guarantee.
    const queued = notifyCommands(w);
    expect(queued).toHaveLength(2);
    expect(new Set(queued.map((c) => c.dedupeKey)).size).toBe(2);
    for (const state of statesOf(w, occId)) {
      expect(slotsOf(w, state.id)).toHaveLength(1);
      expect(slotsOf(w, state.id)[0]!.claimedBy).toBe("w1");
      expect(slotsOf(w, state.id)[0]!.claimFence).toBe(1);
    }

    // Once the lease expires the sibling takes over with a bumped fence, and still queues nothing
    // extra (the claims it inherits are not `pending`).
    w.clock.advance(DEFAULT_LEASE_TTL_MS + MINUTE_MS);
    const taken = tick(w, "w2");
    expect(taken.ran).toBe(true);
    expect(taken.fence).toBe(2);
    expect(notifyCommands(w)).toHaveLength(2);

    // The fence check in the finalising transaction: w1 loses the outbox lease mid-call, so it
    // must not write `sent`, even though HA accepted.
    const sender = fakeHaSender();
    let stolen = false;
    sender.onSend = () => {
      if (stolen) return undefined;
      stolen = true;
      w.clock.advance(DEFAULT_LEASE_TTL_MS + MINUTE_MS);
      writeTx(w.handle.db, (t) =>
        acquireLease(t, LEASE_OUTBOX_DRAIN, "w2", DEFAULT_LEASE_TTL_MS, w.clock.now()),
      );
      return undefined;
    };
    const drained = await drain(w, sender, "w1");
    expect(drained.attempted).toBe(1);
    expect(drained.sent).toBe(0);
    for (const command of notifyCommands(w)) {
      expect(command.state).toBe("queued");
      expect(command.sentAtMs).toBeNull();
    }
    // The HA attempt is still recorded, and the old worker never starts the next call.
    expect(attemptsOf(w, drained.order[0]!).map((attempt) => attempt.outcome)).toEqual(["accepted"]);
    expect(allSlots(w).every((s) => s.state !== "sent")).toBe(true);
  });

  // 59
  it("retries a drain that died mid-call and still sends exactly once", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = soloTask(w);
    tick(w);
    const command = notifyCommands(w)[0]!;

    const sender = fakeHaSender();
    sender.onSend = () => "ha_error";
    const first = await drain(w, sender);
    expect(first.requeued).toBe(1);
    const afterFailure = notifyCommands(w)[0]!;
    expect(afterFailure.state).toBe("queued");
    expect(afterFailure.attemptCount).toBe(1);
    expect(afterFailure.nextAttemptAtMs).toBe(w.clock.now() + BACKOFF_MS[0]!);

    w.clock.advance(BACKOFF_MS[0]!);
    sender.onSend = undefined;
    const second = await drain(w, sender);
    expect(second.sent).toBe(1);
    expect(second.slotsSent).toBe(1);

    const attempts = attemptsOf(w, command.id);
    expect(attempts.map((a) => a.attemptNo)).toEqual([1, 2]);
    expect(attempts.filter((a) => a.outcome === "accepted")).toHaveLength(1);
    expect(sender.calls).toHaveLength(1);
    expect(notifyCommands(w)).toHaveLength(1);
    const state = stateOf(w, occId, w.lucas.id);
    expect(openSlot(w, state.id)!.slotIndex).toBe(1);
  });

  it("reclaims a slot claim left behind by a killed worker without duplicating the command", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = soloTask(w);
    tick(w);
    const state = stateOf(w, occId, w.lucas.id);
    expect(openSlot(w, state.id)!.state).toBe("claimed");

    // The worker never came back; the claim expires.
    w.clock.advance(CLAIM_TTL_MS + MINUTE_MS);
    const next = tick(w);
    expect(next.slotsReclaimed).toBe(1);
    expect(next.slotsClaimed).toBe(1);
    expect(next.commandsQueued).toBe(0); // `notify:<slot>:<service>` already exists
    expect(notifyCommands(w)).toHaveLength(1);
    expect(slotsOf(w, state.id)[0]!.attemptCount).toBe(2);

    const sender = fakeHaSender();
    await drain(w, sender);
    expect(sender.calls).toHaveLength(1);
  });
});

describe("the transport outbox", () => {
  function lastAttempt(w: TestWorld, commandId: string) {
    writeTx(w.handle.db, tx => tx.update(haNotifyCommand).set({ attemptCount: MAX_ATTEMPTS - 1 })
      .where(eq(haNotifyCommand.id, commandId)).run());
  }

  it("retires a failed reminder after completion but keeps an unconfirmed clear actionable on its phone", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = soloTask(w);
    tick(w);
    const sender = fakeHaSender();
    sender.connected = false;
    const reminder = notifyCommands(w)[0]!;
    lastAttempt(w, reminder.id);
    expect((await drain(w, sender)).abandoned).toBe(1);
    tick(w);
    expect(alerts(w).find(row => row.entityId === reminder.id)?.resolvedAtMs).toBeNull();

    w.clock.advance(MINUTE_MS);
    complete(w, occId);
    const clear = clearCommands(w)[0]!;
    lastAttempt(w, clear.id);
    expect((await drain(w, sender)).abandoned).toBe(1);
    const failure = () => alerts(w).find(row => row.entityId === clear.id)!;
    expect(failure().body).toContain("lucas-solo-phone");
    const seen = w.clock.now();
    // Both incidents already existed under the old wording. A new worker revisits them.
    writeTx(w.handle.db, tx => tx.update(appAlert).set({
      title: "Notification could not be delivered", body: "Gave up", acknowledgedAtMs: seen,
    }).where(eq(appAlert.id, failure().id)).run());
    w.clock.advance(DEFAULT_LEASE_TTL_MS + 1);
    expect(tick(w, "new-worker").ran).toBe(true);
    expect(alerts(w).find(row => row.entityId === reminder.id)?.resolvedAtMs).toBe(w.clock.now());
    expect(failure()).toMatchObject({
      title: "An old task reminder may still be visible", body: expect.stringContaining("dismiss it on the phone"),
      acknowledgedAtMs: seen, resolvedAtMs: null,
    });
    expect(failure().body).toContain("mark this alert seen");
    expect(commands(w).every(row => row.state === "abandoned" && row.sentAtMs === null)).toBe(true);
    expect(attemptsOf(w, clear.id).map(row => row.outcome)).toEqual(["ha_unavailable"]);

    // Only an accepted newer clear for this service and tag retires the cleanup warning.
    // An acceptance for the wrong service, tag, operation or an older clear is insufficient.
    for (const [i, patch] of [
      { notifyService: "notify.mobile_app_another" }, { tag: "vh:occ:another:recipient" },
      { kind: "notify" as const }, { createdAtMs: clear.createdAtMs - 1 },
    ].entries()) {
      writeTx(w.handle.db, tx => tx.insert(haNotifyCommand).values({
        ...clear, id: newId(), createdAtMs: w.clock.now(), sentAtMs: w.clock.now(), state: "sent",
        dedupeKey: `other-acceptance-${i}`, ...patch,
      }).run());
    }
    w.clock.advance(DEFAULT_LEASE_TTL_MS + 1);
    tick(w, "another-worker");
    expect(failure().resolvedAtMs).toBeNull();
    const recipient = stateOf(w, occId, w.lucas.id);
    writeTx(w.handle.db, tx => enqueueClearCommands(tx, w.ctx, recipient));
    sender.connected = true;
    expect((await drain(w, sender)).sent).toBe(1);
    expect(failure()).toMatchObject({ resolvedAtMs: w.clock.now(), acknowledgedAtMs: seen });
    expect(clearCommands(w).find(row => row.id === clear.id)).toMatchObject({
      state: "abandoned", sentAtMs: null, lastError: "ha_unavailable",
    });
  });

  it.each(["scoped", "legacy"])("keeps a failed %s digest actionable only while its recipient still needs it", async format => {
    const w = open("2027-01-01T10:00:00Z");
    makeDevice(w, w.lucas.id);
    const addTask = (title: string) => makeOccurrence(w, {
      title, dueDate: "2027-01-04", assignmentMode: "user", assigneeUserId: w.lucas.id,
    });
    const one = addTask("First visit");
    const two = addTask("Second visit");
    tick(w);
    w.clock.set(at("2027-01-05T10:00:00Z"));
    tick(w, "w1", { catchupDigestThreshold: 1 });
    const digest = notifyCommands(w)[0]!;
    expect(digest.tag).toBe(digestTagFor(w.lucas.id));
    if (format === "legacy") {
      const { digestSlotIds, ...payload } = JSON.parse(digest.payloadJson);
      expect(digestSlotIds).toHaveLength(2);
      writeTx(w.handle.db, tx => tx.update(haNotifyCommand).set({ payloadJson: JSON.stringify(payload) })
        .where(eq(haNotifyCommand.id, digest.id)).run());
    }
    lastAttempt(w, digest.id);
    const sender = fakeHaSender();
    sender.connected = false;
    await drain(w, sender);
    const failure = () => alerts(w).find(row => row.entityId === digest.id)!;
    expect(failure().title).toBe("Overdue task summary could not be confirmed");
    complete(w, one, "2027-01-05");
    tick(w);
    expect(failure().resolvedAtMs).toBeNull();
    const unrelated = addTask("Later task for this member");
    complete(w, two, "2027-01-05");
    tick(w);
    expect(failure().resolvedAtMs).toBe(format === "scoped" ? w.clock.now() : null);
    complete(w, unrelated, "2027-01-05");
    tick(w);
    expect(failure().resolvedAtMs).toBe(w.clock.now());
    expect(attemptsOf(w, digest.id).map(attempt => attempt.outcome)).toEqual(["ha_unavailable"]);
  });

  // 60
  it("backs off while HA is unreachable and sends once on reconnect", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = soloTask(w);
    tick(w);
    const command = notifyCommands(w)[0]!;
    const state = stateOf(w, occId, w.lucas.id);

    const sender = fakeHaSender();
    sender.connected = false;
    for (const expected of [BACKOFF_MS[0]!, BACKOFF_MS[1]!, BACKOFF_MS[2]!]) {
      const result = await drain(w, sender);
      expect(result.requeued).toBe(1);
      expect(result.sent).toBe(0);
      const row = notifyCommands(w)[0]!;
      expect(row.state).toBe("queued");
      expect(row.lastError).toBe("ha_unavailable");
      expect(row.nextAttemptAtMs).toBe(w.clock.now() + expected);
      w.clock.advance(expected);
    }
    const attempts = attemptsOf(w, command.id);
    expect(attempts).toHaveLength(3);
    expect(attempts.every((a) => a.outcome === "ha_unavailable")).toBe(true);
    // Nothing was sent, so nothing advanced: no `sent_at_ms`, no successor slot.
    expect(slotsOf(w, state.id)).toHaveLength(1);
    expect(slotsOf(w, state.id)[0]!.state).not.toBe("sent");
    expect(slotsOf(w, state.id)[0]!.sentAtMs).toBeNull();
    expect(stateOf(w, occId, w.lucas.id).lastSentAtMs).toBeNull();

    sender.connected = true;
    const reconnected = await drain(w, sender);
    expect(reconnected.sent).toBe(1);
    expect(sender.calls).toHaveLength(1);
    expect(attemptsOf(w, command.id)).toHaveLength(4);
    expect(openSlot(w, state.id)!.scheduledAtMs).toBe(T[1]);
  });

  // 61
  it("clears every device after completing during an outage without replaying the old push", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = sharedTask(w);
    makeDevice(w, w.lucas.id, { label: "lucas-tablet" });
    tick(w);
    expect(notifyCommands(w)).toHaveLength(3);

    const sender = fakeHaSender();
    sender.connected = false;
    const failed = await drain(w, sender);
    expect(failed.sent).toBe(0);

    // A completion lands while HA is still down.
    complete(w, occId);
    expect(clearCommands(w).map((command) => command.notifyService).sort()).toEqual(
      notifyCommands(w).map((command) => command.notifyService).sort(),
    );
    expect(clearCommands(w).every((c) => c.state === "queued")).toBe(true);
    // A clear already queued for this phone can still remove its old banner after it is muted.
    writeTx(w.handle.db, (tx) => tx.update(userNotifyDevice).set({ isActive: false })
      .where(eq(userNotifyDevice.notifyService, "notify.mobile_app_lucas_tablet")).run());

    w.clock.advance(BACKOFF_MS[0]!);
    sender.connected = true;
    const drained = await drain(w, sender);
    expect(drained.sent).toBe(3);

    const kindById = new Map(commands(w).map((c) => [c.id, c.kind]));
    expect(drained.order.map((id) => kindById.get(id))).toEqual([
      "clear",
      "clear",
      "clear",
    ]);
    expect(clearCommands(w).every((c) => c.state === "sent")).toBe(true);
    expect(drained.slotsSent).toBe(0);
    await drain(w, sender);
    expect(notifyCommands(w).every((c) => c.state === "abandoned" && c.lastError === SUPERSEDED_COMMAND)).toBe(true);
    expect(sender.calls.map((command) => command.kind)).toEqual(["clear", "clear", "clear"]);
  });

  it.each(["mute", "remove"] as const)("does not retry a queued push after device %s", async (change) => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = soloTask(w);
    const retiringService = "notify.mobile_app_fixture_tablet";
    const retiring = makeDevice(w, w.lucas.id, { label: "Fixture tablet", notifyService: retiringService });
    tick(w);
    const sender = fakeHaSender();
    sender.onSend = (command) => command.notifyService === retiringService ? "ha_unavailable" : "accepted";
    await drain(w, sender);
    const original = openSlot(w, stateOf(w, occId, w.lucas.id).id)!;
    expect(sender.calls).toHaveLength(1);
    expect(notifyCommands(w).find((row) => row.notifyService === retiringService)?.state).toBe("queued");

    writeTx(w.handle.db, (tx) => {
      if (change === "mute") tx.update(userNotifyDevice).set({ isActive: false }).where(eq(userNotifyDevice.id, retiring)).run();
      else tx.delete(userNotifyDevice).where(eq(userNotifyDevice.id, retiring)).run();
    });
    w.clock.advance(BACKOFF_MS[0]);
    sender.onSend = undefined;
    const resumed = await drain(w, sender);
    expect(resumed.attempted).toBe(0);
    expect(resumed.slotsSent).toBe(1);
    expect(sender.calls).toHaveLength(1);
    const ledger = notifyCommands(w).find((row) => row.notifyService === retiringService)!;
    expect(ledger).toMatchObject({ state: "abandoned", lastError: SUPERSEDED_COMMAND });
    expect(attemptsOf(w, ledger.id)).toHaveLength(1);
    expect(w.handle.db.select().from(reminderSlot).where(eq(reminderSlot.id, original.id)).get()).toMatchObject({
      state: "sent", sentAtMs: T[0],
    });
    expect(openSlot(w, original.recipientStateId)).toMatchObject({ scheduledAtMs: T[1] });
  });

  it.each(["removed", "reassigned", "retained", "muted"] as const)(
    "checks the recipient’s destinations after a new phone accepts and the exhausted service was %s",
    async change => {
      const w = open("2027-01-04T07:00:00Z");
      const { occId } = soloTask(w);
      tick(w);
      const original = notifyCommands(w)[0]!;
      lastAttempt(w, original.id);
      const sender = fakeHaSender();
      sender.onSend = () => "ha_error";
      expect((await drain(w, sender)).abandoned).toBe(1);
      const failure = notifyCommands(w)[0]!;
      const attempts = attemptsOf(w, failure.id);
      expect(failure).toMatchObject({ state: "abandoned", lastError: "ha_error", attemptCount: MAX_ATTEMPTS });

      writeTx(w.handle.db, tx => {
        const old = eq(userNotifyDevice.notifyService, failure.notifyService);
        if (change === "removed") tx.delete(userNotifyDevice).where(old).run();
        if (change === "reassigned") tx.update(userNotifyDevice).set({ userId: w.marja.id }).where(old).run();
        if (change === "muted") tx.update(userNotifyDevice).set({ isActive: false }).where(old).run();
      });
      const service = "notify.mobile_app_fixture_new_phone";
      makeDevice(w, w.lucas.id, { notifyService: service });
      w.clock.advance(CLAIM_TTL_MS + MINUTE_MS);
      expect(tick(w)).toMatchObject({ slotsReclaimed: 1, commandsQueued: 1 });
      expect(stateOf(w, occId, w.lucas.id)).toMatchObject({ lastSentAtMs: null, nextSlotIndex: 0 });

      sender.onSend = undefined;
      const advances = change === "removed" || change === "reassigned";
      expect(await drain(w, sender)).toMatchObject({ sent: 1, slotsSent: advances ? 1 : 0 });
      expect(sender.calls).toMatchObject([{ slotId: original.slotId, notifyService: service }]);
      expect(notifyCommands(w).find(row => row.id === failure.id)).toEqual(failure);
      expect(attemptsOf(w, failure.id)).toEqual(attempts);
      const recipient = stateOf(w, occId, w.lucas.id);
      expect(recipient.nextSlotIndex).toBe(advances ? 1 : 0);
      expect(recipient.lastSentAtMs).toBe(advances ? w.clock.now() : null);
      expect(openSlot(w, recipient.id)).toMatchObject(advances ? { scheduledAtMs: T[1] } : { id: original.slotId });
    },
  );

  it("replans a slot when its only queued route belonged to a replaced phone", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = soloTask(w);
    tick(w);
    const state = stateOf(w, occId, w.lucas.id);
    const original = openSlot(w, state.id)!;
    const sender = fakeHaSender();
    sender.connected = false;
    await drain(w, sender);
    writeTx(w.handle.db, (tx) => tx.delete(userNotifyDevice).where(eq(userNotifyDevice.userId, w.lucas.id)).run());
    const replacementService = "notify.mobile_app_fixture_replacement";
    makeDevice(w, w.lucas.id, { label: "Replacement phone", notifyService: replacementService });
    w.clock.advance(BACKOFF_MS[0]);
    sender.connected = true;
    expect((await drain(w, sender)).attempted).toBe(0);
    expect(openSlot(w, state.id)).toBeUndefined();
    expect(stateOf(w, occId, w.lucas.id)).toMatchObject({ lastSentAtMs: null, nextSlotIndex: 0 });

    tick(w);
    expect((await drain(w, sender)).slotsSent).toBe(1);
    expect(sender.calls.map((command) => command.notifyService)).toEqual([replacementService]);
    expect(sender.calls[0]?.slotId).not.toBe(original.id);
  });

  it.each(["accepted", "timeout"] as const)(
    "clears a reminder whose in-flight call returned %s during completion",
    async (outcome) => {
      const w = open("2027-01-04T07:00:00Z");
      const { occId } = soloTask(w);
      tick(w);
      const sender = fakeHaSender();
      sender.onSend = () => {
        complete(w, occId);
        return outcome;
      };
      await drain(w, sender);
      sender.onSend = undefined;
      w.clock.advance(BACKOFF_MS[0]);
      await drain(w, sender);
      await drain(w, sender);

      expect(sender.calls.map((command) => command.kind)).toEqual(
        outcome === "accepted" ? ["notify", "clear"] : ["clear"],
      );
      const reminder = notifyCommands(w)[0]!;
      expect(attemptsOf(w, reminder.id).map((attempt) => attempt.outcome)).toEqual([outcome]);
      expect(reminder.state).toBe(outcome === "accepted" ? "sent" : "abandoned");
      expect(openSlot(w, stateOf(w, occId, w.lucas.id).id)).toBeUndefined();
    },
  );

  it("suppresses only the removed assignee's queued reminder", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = sharedTask(w);
    tick(w);
    writeTx(w.handle.db, (tx) => {
      const current = tx.update(maintenanceOccurrence)
        .set({ assignmentMode: "user", assigneeUserId: w.marja.id })
        .where(eq(maintenanceOccurrence.id, occId))
        .returning()
        .get();
      ensureRecipientStates(tx, w.ctx, current);
    });

    const sender = fakeHaSender();
    await drain(w, sender);
    await drain(w, sender);
    expect(sender.calls.map(({ kind, tag }) => ({ kind, tag }))).toEqual([
      { kind: "clear", tag: tagFor(occId, w.lucas.id) },
      { kind: "notify", tag: tagFor(occId, w.marja.id) },
    ]);
  });

  it("holds the next reminder behind a clear that is backing off for its tag and device", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = soloTask(w);
    const sender = fakeHaSender();
    await tickAndDrain(w, sender);
    writeTx(w.handle.db, (tx) => postpone(tx, w.ctx, occId, "2027-01-05", "waiting for filters"));
    w.clock.set(instantOf("2027-01-05", "09:00", TZ));
    tick(w);
    sender.onSend = (command) => command.kind === "clear" ? "timeout" : undefined;
    const first = await drain(w, sender);
    expect(first.requeued).toBe(1);
    expect((await drain(w, sender)).attempted).toBe(0);
    expect(sender.calls.map((command) => command.kind)).toEqual(["notify"]);

    sender.onSend = undefined;
    w.clock.advance(BACKOFF_MS[0]);
    await drain(w, sender);
    await drain(w, sender);
    expect(sender.calls.map((command) => command.kind)).toEqual(["notify", "clear", "notify"]);
  });

  // 62
  it("records `sent` when HA accepts, and has nowhere to record `delivered`", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = soloTask(w);
    const sender = fakeHaSender();
    await tickAndDrain(w, sender);

    const command = notifyCommands(w)[0]!;
    expect(command.state).toBe("sent");
    expect(command.sentAtMs).toBe(w.clock.now());
    const state = stateOf(w, occId, w.lucas.id);
    const fired = slotsOf(w, state.id).find((s) => s.state === "sent")!;
    expect(fired.sentAtMs).toBe(w.clock.now());
    // Positive delivery evidence only ever comes from an action event.
    expect(state.interactedAtMs).toBeNull();

    const columns = w.handle.sqlite
      .prepare(
        `SELECT m.name AS tbl, p.name AS col
           FROM sqlite_master m JOIN pragma_table_info(m.name) p
          WHERE m.type = 'table'`,
      )
      .all() as Array<{ tbl: string; col: string }>;
    expect(columns.length).toBeGreaterThan(0);
    expect(columns.filter((row) => /delivered/i.test(row.col))).toEqual([]);
  });
});

describe("re-anchoring and failures", () => {
  // 67
  it("re-anchors every recipient to the new due date on postpone", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const { occId } = sharedTask(w);
    const sender = fakeHaSender();
    await tickAndDrain(w, sender);
    for (const state of statesOf(w, occId)) {
      expect(openSlot(w, state.id)!.slotIndex).toBe(1);
    }

    w.clock.set(at("2027-01-06T10:00:00Z"));
    writeTx(w.handle.db, (t) => postpone(t, w.ctx, occId, "2027-02-01", "waiting for filters"));

    for (const state of statesOf(w, occId)) {
      expect(state.anchorDate).toBe("2027-02-01");
      expect(state.nextSlotIndex).toBe(0);
      expect(state.state).toBe("active");
      expect(openSlot(w, state.id)).toBeUndefined();
      expect(
        slotsOf(w, state.id).some((s) => s.state === "cancelled" && s.cancelReason === "postponed"),
      ).toBe(true);
    }

    // The postpone also clears the now-untrue "due" push from both phones.
    expect(clearCommands(w)).toHaveLength(2);

    // No reminder fires until the new due date, and then at index 0 from the new anchor.
    const notifyCalls = () => sender.calls.filter((c) => c.kind === "notify");
    w.clock.set(at("2027-01-25T07:00:00Z"));
    await tickAndDrain(w, sender);
    expect(notifyCalls()).toHaveLength(2);

    w.clock.set(instantOf("2027-02-01", "09:00", TZ));
    await tickAndDrain(w, sender);
    expect(notifyCalls()).toHaveLength(4);
    for (const state of statesOf(w, occId)) {
      const fired = slotsOf(w, state.id).filter((s) => s.state === "sent");
      expect(fired.at(-1)!.slotIndex).toBe(0);
      expect(fired.at(-1)!.scheduledAtMs).toBe(instantOf("2027-02-01", "09:00", TZ));
    }
  });

  it("clears a restored phone alert during quiet hours and raises a fresh one if the phone is muted again", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const planId = makePlan(w, { rule: SIX_MONTHS, anchorDate: "2026-07-04" });
    makeOccurrence(w, { planId, dueDate: "2027-01-04" });
    const sender = fakeHaSender();

    tick(w);
    const original = alerts(w).find((row) => row.entityId === w.lucas.id)!;
    const sibling = alerts(w).find((row) => row.entityId === w.marja.id)!;
    writeTx(w.handle.db, (tx) => tx.update(appAlert)
      .set({ acknowledgedAtMs: w.clock.now(), acknowledgedBy: w.lucas.id })
      .where(eq(appAlert.id, original.id)).run());

    // A configured phone and unresolved alert can coexist in databases from older releases.
    const phone = makeDevice(w, w.lucas.id, { label: "replacement-phone" });
    w.clock.set(instantOf("2027-01-05", "03:00", TZ));
    const quiet = await tickAndDrain(w, sender);
    expect(quiet.tick.slotsHeld).toBe(2);
    expect(sender.calls).toHaveLength(0);
    expect(alerts(w).find((row) => row.id === original.id)).toMatchObject({
      resolvedAtMs: w.clock.now(),
      acknowledgedBy: w.lucas.id,
    });
    expect(alerts(w).find((row) => row.id === sibling.id)?.resolvedAtMs).toBeNull();

    w.clock.set(instantOf("2027-01-05", "08:00", TZ));
    await tickAndDrain(w, sender);
    expect(sender.calls).toHaveLength(1);
    expect(sender.calls[0]?.tag).toContain(w.lucas.id);

    writeTx(w.handle.db, (tx) => tx.update(userNotifyDevice)
      .set({ isActive: false }).where(eq(userNotifyDevice.id, phone)).run());
    w.clock.set(T[1]!);
    tick(w);

    const ongoing = alerts(w).filter((row) => row.resolvedAtMs === null);
    expect(ongoing).toHaveLength(2);
    expect(ongoing.find((row) => row.entityId === w.lucas.id)).toMatchObject({
      firstSeenAtMs: T[1],
      acknowledgedAtMs: null,
      seenCount: 1,
    });
    expect(ongoing.find((row) => row.entityId === w.marja.id)?.id).toBe(sibling.id);
  });

  // 68
  it("fails the slot and raises an alert when a recipient has no notify device", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const planId = makePlan(w, { rule: SIX_MONTHS, anchorDate: "2026-07-04" });
    const occId = makeOccurrence(w, { planId, dueDate: "2027-01-04" });

    const result = tick(w);
    expect(result.ran).toBe(true);
    expect(result.slotsFailed).toBe(2);
    expect(result.slotsClaimed).toBe(0);
    expect(result.commandsQueued).toBe(0);
    for (const state of statesOf(w, occId)) {
      const slot = slotsOf(w, state.id)[0]!;
      expect(slot.state).toBe("failed");
      expect(slot.cancelReason).toBe("no_device");
    }
    const raised = alerts(w);
    expect(raised).toHaveLength(2);
    expect(new Set(raised.map((a) => a.kind))).toEqual(new Set(["notify_device_missing"]));
    expect(new Set(raised.map((a) => a.entityId))).toEqual(new Set([w.lucas.id, w.marja.id]));

    // The next tick must not crash and must not multiply the alerts.
    w.clock.advance(MINUTE_MS);
    const again = tick(w);
    expect(again.ran).toBe(true);
    expect(again.slotsFailed).toBe(2);
    expect(alerts(w)).toHaveLength(2);
    expect(alerts(w).every((a) => a.seenCount === 2)).toBe(true);

    // Still no fabricated history of any kind.
    expect(w.handle.db.select().from(completion).all()).toHaveLength(0);
    expect(w.handle.db.select().from(stockTransaction).all()).toHaveLength(0);
    expect(
      w.handle.db
        .select()
        .from(haNotifyCommand)
        .where(eq(haNotifyCommand.kind, "notify"))
        .all(),
    ).toHaveLength(0);
    expect(
      w.handle.db
        .select()
        .from(maintenanceOccurrence)
        .where(eq(maintenanceOccurrence.id, occId))
        .all()[0]!.status,
    ).toBe("due");
  });
});

describe("same-day manual routines", () => {
  function family(w: TestWorld, count: number, shared = false) {
    makeDevice(w, w.lucas.id);
    if (shared) makeDevice(w, w.marja.id);
    const attachmentId = newId();
    const now = w.clock.now();
    writeTx(w.handle.db, tx => tx.insert(attachment).values({
      id: attachmentId, kind: "manual", mime: "application/pdf", byteSize: 1, sha256: "a".repeat(64),
      storagePath: "fixture.pdf", originalFilename: "fixture.pdf", createdAtMs: now, updatedAtMs: now,
    }).run());
    return Array.from({ length: count }, (_, i) => {
      const assetId = makeAsset(w, { name: `Fan ${i + 1}` });
      const assignment = shared ? {} : { assignmentMode: "user" as const, assigneeUserId: w.lucas.id };
      const planId = makePlan(w, { ...assignment, assetId, rule: SIX_MONTHS, anchorDate: "2026-07-04" });
      writeTx(w.handle.db, tx => {
        tx.update(asset).set({ manufacturer: "Example", modelName: "FV-2" }).where(eq(asset.id, assetId)).run();
        tx.insert(planFileCitation).values({ planId, attachmentId, page: 8 }).run();
        tx.insert(attachmentLink).values({
          id: newId(), attachmentId, entityKind: "asset", entityId: assetId, role: "manual",
        }).run();
      });
      const id = makeOccurrence(w, { ...assignment, planId, assetId, dueDate: "2027-01-04" });
      return { id, assetId, planId };
    });
  }

  it("sends one URI-only summary per recipient across the drain limit and keeps independent slots", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const units = family(w, 32, true);
    const sender = fakeHaSender();
    tick(w);
    expect((await drain(w, sender, "w1", 1)).slotsSent).toBe(32);
    expect((await drain(w, sender, "w1", 1)).slotsSent).toBe(32);
    expect(sender.calls).toHaveLength(2);
    expect(new Set(sender.calls.map(row => row.tag)).size).toBe(2);
    for (const command of sender.calls) {
      expect(command.tag).toMatch(/^vh:manual:/);
      const { data, message } = payloadOf(command);
      expect(message).toBe("32 units · Due today");
      expect(data.url).toMatch(/\/today\?scope=mine$/);
      expect(data.actions).toEqual([{ action: "URI", title: "Review", uri: data.url }]);
      expect(data.action_data).toBeUndefined();
    }
    for (const { id } of units) {
      for (const state of statesOf(w, id)) {
        const [sent, next] = slotsOf(w, state.id);
        expect(sent).toMatchObject({ state: "sent", offeredActionsJson: '["URI"]' });
        expect(next).toMatchObject({ state: "pending", slotIndex: 1 });
      }
      expect(notifiedEvents(w, id)).toHaveLength(2);
    }
    expect(w.handle.db.select().from(completion).all()).toHaveLength(0);
  });

  it("rechecks a failed summary, clears only after the last unit leaves and fires a snooze individually", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const units = family(w, 3);
    const sender = fakeHaSender();
    sender.connected = false;
    tick(w);
    expect((await drain(w, sender)).requeued).toBe(3);
    const tag = notifyCommands(w)[0]!.tag;
    expect(statesOf(w, units[0]!.id)[0]!.lastSentAtMs).toBeNull();
    complete(w, units[0]!.id);
    w.clock.advance(CLAIM_TTL_MS + 1);
    tick(w);
    sender.connected = true;
    expect((await drain(w, sender)).slotsSent).toBe(2);
    const summaries = sender.calls.filter(row => row.tag === tag);
    expect(summaries).toHaveLength(1);
    expect(payloadOf(summaries[0]!).message).toBe("2 units · Due today");
    complete(w, units[1]!.id);
    expect(clearCommands(w).some(row => row.tag === tag)).toBe(false);
    const until = w.clock.now() + HOUR_MS;
    writeTx(w.handle.db, tx => snooze(tx, w.ctx, units[2]!.id, w.lucas.id, until));
    expect(clearCommands(w).filter(row => row.tag === tag)).toHaveLength(1);
    await drain(w, sender);
    w.clock.set(until);
    await tickAndDrain(w, sender);
    const last = sender.calls.at(-1)!;
    expect(last.tag).toBe(tagFor(units[2]!.id, w.lucas.id));
    expect(payloadOf(last).message).toContain("Fan 3");
    expect(payloadOf(last).data.actions.some(action => action.action === "vh_done")).toBe(true);
  });

  it("keeps a single failed summary alert until every affected unit is resolved", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const units = family(w, 2);
    tick(w);
    const sender = fakeHaSender();
    sender.connected = false;
    writeTx(w.handle.db, tx => tx.update(haNotifyCommand).set({ attemptCount: MAX_ATTEMPTS - 1 }).run());
    expect((await drain(w, sender)).abandoned).toBe(2);
    expect(alerts(w)).toHaveLength(1);
    complete(w, units[0]!.id);
    tick(w);
    expect(alerts(w)[0]?.resolvedAtMs).toBeNull();
    complete(w, units[1]!.id);
    tick(w);
    expect(alerts(w)[0]?.resolvedAtMs).toBe(w.clock.now());
  });

  it("keeps ambiguous, different-page, professional, high-priority and newly blocked tasks separate", async () => {
    const w = open("2027-01-04T07:00:00Z");
    const units = family(w, 7);
    writeTx(w.handle.db, tx => {
      tx.update(asset).set({ modelName: "unknown" }).where(eq(asset.id, units[0]!.assetId)).run();
      tx.update(planFileCitation).set({ page: 9 }).where(eq(planFileCitation.planId, units[1]!.planId)).run();
      tx.update(maintenancePlan).set({ requiresProfessional: true }).where(eq(maintenancePlan.id, units[2]!.planId)).run();
      tx.update(maintenanceOccurrence).set({ priority: "high" }).where(eq(maintenanceOccurrence.id, units[3]!.id)).run();
    });
    tick(w);
    writeTx(w.handle.db, tx => tx.update(maintenanceOccurrence).set({ blockedReason: "Needs access" })
      .where(eq(maintenanceOccurrence.id, units[4]!.id)).run());
    const sender = fakeHaSender();
    await drain(w, sender);
    await drain(w, sender);
    const individual = sender.calls.filter(row => row.tag.startsWith("vh:occ:"));
    expect(individual).toHaveLength(5);
    expect(sender.calls.filter(row => row.tag.startsWith("vh:manual:")).map(row => payloadOf(row).message))
      .toEqual(["2 units · Due today"]);
    expect(individual.map(row => payloadOf(row).message).sort())
      .toEqual([1, 2, 3, 4, 5].map(i => `Fan ${i} · Due today`));
    const professional = individual.find(row => row.tag === tagFor(units[2]!.id, w.lucas.id))!;
    expect(payloadOf(professional).data.actions[2]!.uri).toContain("?view=record-work");
  });
});
