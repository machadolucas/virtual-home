/**
 * The transport outbox drain (§4.4, §4.8). Runs every 5 s, guarded by the `outbox_drain` lease.
 *
 * Why an outbox at all: **a clear must survive an HA outage.** If a task is completed while Home
 * Assistant is down, the "stop reminding" command cannot be dropped — so clears are rows, they
 * drain **before** notifies, and they retry with backoff until HA takes them.
 *
 * `sent` means HA accepted the service call. It is never "delivered" (§4.9) — HA → APNs → phone is
 * not observable to us, and nothing in the scheduling logic depends on it.
 */
import { and, asc, eq, gt, inArray, isNull, lt, lte, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { writeTx, type Db, type DbHandle } from "@/db/client";
import { newId } from "@/db/ids";
import { userNotifyDevice } from "@/db/schema/household";
import { appAlert } from "@/db/schema/inventory";
import { maintenanceOccurrence } from "@/db/schema/maintenance";
import {
  SLOT_OPEN_STATES,
  deliveryAttempt,
  haNotifyCommand,
  notificationRecipientState,
  reminderSlot,
  type DeliveryOutcome,
} from "@/db/schema/notifications";
import { loadHousehold, type DomainCtx, type HouseholdSettings } from "../occurrence";
import { isActiveMember } from "../memberAccess";
import { localDateOf, type Clock } from "../time";
import { raiseAppAlert } from "./alerts";
import { DEFAULT_LEASE_TTL_MS, LEASE_OUTBOX_DRAIN, acquireLease, holdsLease } from "./lease";
import { MANUAL_TAG_PREFIX, manualReminderGroups, manualTagFor } from "./manualGroup";
import {
  ACTION_DONE, bodyFor, buildDigestPayload, buildManualPayload, buildNotifyPayload,
  offeredAction, offeredActionIds, quickDoneOffer, storedNotificationOffer,
} from "./payload";
import { activeDevices, LIVE_RECIPIENT_STATES } from "./recipients";
import type { NotifyCommandRow } from "./recipients";
import { advanceSeriesAfterSend } from "./series";

/** What a sender may report back. Anything else is a bug in the sender. */
export type SendOutcome = "accepted" | "ha_unavailable" | "ha_error" | "timeout";

/** 30 s, 1 m, 2 m, 5 m, 15 m, 30 m, then constant 30 m. */
export const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000] as const;

/** After this many failed attempts a command is abandoned and the owner is alerted. */
export const MAX_ATTEMPTS = 200;

/** Obsolete commands stay in the ledger without appearing as worker delivery failures. */
export const SUPERSEDED_COMMAND = "superseded";

export function backoffFor(attemptCount: number): number {
  const index = Math.min(Math.max(attemptCount, 1), BACKOFF_MS.length) - 1;
  return BACKOFF_MS[index] ?? BACKOFF_MS[BACKOFF_MS.length - 1]!;
}

export interface DrainOutboxInput {
  handle: DbHandle;
  clock: Clock;
  workerId: string;
  /** Performs the actual HA service call. Injected, so tests never need a socket. */
  sender: (command: NotifyCommandRow) => Promise<SendOutcome>;
  limit?: number;
  settings?: Partial<HouseholdSettings>;
  leaseTtlMs?: number;
}

export interface DrainOutboxResult {
  ran: boolean;
  fence: number | null;
  attempted: number;
  sent: number;
  requeued: number;
  abandoned: number;
  /** Commands whose claim had expired (worker killed mid-call) and were returned to `queued`. */
  reclaimed: number;
  /** Slots whose every sibling command is now `sent`, so the series advanced. */
  slotsSent: number;
  /** Command ids in the order they were attempted — clears first. */
  order: string[];
}

function ctxFor(clock: Clock, settings: HouseholdSettings): DomainCtx {
  return { clock, tz: settings.timezone, actorUserId: null, actorKind: "worker" };
}

/** Queued commands that are due for an attempt, clears first, then oldest first. */
function claimable(tx: Db, now: number, limit: number, group?: NotifyCommandRow): NotifyCommandRow[] {
  const pendingClear = alias(haNotifyCommand, "pending_clear");
  return tx
    .select()
    .from(haNotifyCommand)
    .where(
      and(
        eq(haNotifyCommand.state, "queued"),
        group && and(eq(haNotifyCommand.kind, "notify"), eq(haNotifyCommand.tag, group.tag),
          eq(haNotifyCommand.notifyService, group.notifyService)),
        or(isNull(haNotifyCommand.nextAttemptAtMs), lte(haNotifyCommand.nextAttemptAtMs, now)),
        or(
          eq(haNotifyCommand.kind, "clear"),
          // A clear may be backing off. Keep a newer reminder for this exact device and tag
          // behind it, or a later retry can erase the newer reminder.
          notExists(tx.select({ id: pendingClear.id }).from(pendingClear).where(and(
            eq(pendingClear.kind, "clear"),
            eq(pendingClear.tag, haNotifyCommand.tag),
            eq(pendingClear.notifyService, haNotifyCommand.notifyService),
            inArray(pendingClear.state, ["queued", "claimed"]),
          ))),
        ),
      ),
    )
    // Clears jump the queue: a stale "you still have a task" push is worse than a late reminder.
    .orderBy(sql`(${haNotifyCommand.kind} = 'clear') DESC`, asc(haNotifyCommand.createdAtMs))
    .limit(limit)
    .all();
}

function dueReminder(tx: Db, command: NotifyCommandRow) {
  if (command.kind !== "notify" || !command.slotId || !command.recipientStateId) return null;
  const entry = tx.select({ state: notificationRecipientState, occ: maintenanceOccurrence, slot: reminderSlot })
    .from(reminderSlot)
    .innerJoin(notificationRecipientState, eq(notificationRecipientState.id, reminderSlot.recipientStateId))
    .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, notificationRecipientState.occurrenceId))
    .where(and(
      eq(reminderSlot.id, command.slotId),
      inArray(reminderSlot.state, [...SLOT_OPEN_STATES]),
      eq(notificationRecipientState.id, command.recipientStateId),
      inArray(notificationRecipientState.state, [...LIVE_RECIPIENT_STATES]),
      eq(maintenanceOccurrence.status, "due"),
      eq(notificationRecipientState.anchorDate, maintenanceOccurrence.dueDate),
      or(eq(maintenanceOccurrence.assignmentMode, "shared"),
        eq(maintenanceOccurrence.assigneeUserId, notificationRecipientState.recipientUserId)),
    )).get();
  if (!entry || !isActiveMember(tx, entry.state.recipientUserId)) return null;
  return command.tag === entry.state.tag || command.tag.startsWith(MANUAL_TAG_PREFIX) ? entry : null;
}

/**
 * Catch-up digests contain no action nonce. Recent commands retain their source slots so each
 * retry can reflect the work that still belongs to this recipient. Older commands carry only a
 * link and a count, so they can be sent with generic copy while overdue work exists.
 */
function currentDigestPayload(tx: Db, command: NotifyCommandRow, baseUrl = ""): string | null | undefined {
  const prefix = "vh:digest:";
  const userId = command.tag.slice(prefix.length);
  if (!isActiveMember(tx, userId) || !activeDevices(tx, userId).some((device) => device.notifyService === command.notifyService)) return null;

  let stored: unknown;
  try {
    stored = JSON.parse(command.payloadJson);
  } catch {
    // Let the sender account for a damaged payload through its usual failed-attempt path.
    return command.payloadJson;
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return command.payloadJson;
  const { digestSlotIds } = stored as Record<string, unknown>;
  const payload = buildDigestPayload(userId, 0, baseUrl);
  const dueForRecipient = and(
    eq(notificationRecipientState.recipientUserId, userId),
    or(eq(maintenanceOccurrence.assignmentMode, "shared"), eq(maintenanceOccurrence.assigneeUserId, userId)),
    eq(notificationRecipientState.state, "active"),
    eq(maintenanceOccurrence.status, "due"),
    eq(notificationRecipientState.anchorDate, maintenanceOccurrence.dueDate),
  );
  if (digestSlotIds === undefined) {
    const due = tx.select({ id: notificationRecipientState.id }).from(notificationRecipientState)
      .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, notificationRecipientState.occurrenceId))
      .where(dueForRecipient)
      .get();
    return due ? JSON.stringify({ ...payload, message: "Review your overdue maintenance tasks" }) : null;
  }
  // Invalid scope cannot be sent, but is also not evidence that a past service failure is obsolete.
  if (!Array.isArray(digestSlotIds) || !digestSlotIds.length ||
      !digestSlotIds.every((id) => typeof id === "string" && id.length > 0)) return undefined;
  const count = tx.select({ id: reminderSlot.id }).from(reminderSlot)
    .innerJoin(notificationRecipientState, eq(notificationRecipientState.id, reminderSlot.recipientStateId))
    .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, notificationRecipientState.occurrenceId))
    .where(and(
      inArray(reminderSlot.id, digestSlotIds),
      eq(reminderSlot.state, "sent"),
      eq(notificationRecipientState.lastSentAtMs, reminderSlot.sentAtMs),
      eq(notificationRecipientState.updatedAtMs, reminderSlot.sentAtMs),
      eq(notificationRecipientState.lastSentSlotIndex, reminderSlot.slotIndex),
      dueForRecipient,
    ))
    .all().length;
  return count > 0 ? JSON.stringify(buildDigestPayload(userId, count, baseUrl)) : null;
}

/**
 * A manual banner spans the entire ready group on one phone, even across a drain's
 * usual 20-row limit. Every member is fenced and settled through the normal slot path.
 * Rebuild links on retries too, including commands queued before a change of origin.
 */
function currentCommands(
  tx: Db, current: NotifyCommandRow, ctx: DomainCtx, settings: HouseholdSettings, result: DrainOutboxResult,
): NotifyCommandRow[] {
  const baseUrl = settings.appBaseUrl;
  if (current.kind === "clear") return [current];
  function supersede(command: NotifyCommandRow, live: boolean) {
    tx.update(haNotifyCommand)
      .set({ state: "abandoned", nextAttemptAtMs: null, lastError: SUPERSEDED_COMMAND })
      .where(eq(haNotifyCommand.id, command.id)).run();
    if (live && command.slotId && settleSlot(tx, ctx, settings, command.slotId)) result.slotsSent += 1;
  }
  if (!current.slotId && current.tag.startsWith("vh:digest:")) {
    const payloadJson = currentDigestPayload(tx, current, baseUrl);
    if (payloadJson) return [{ ...current, payloadJson }];
    supersede(current, false);
    return [];
  }
  const grouped = current.tag.startsWith(MANUAL_TAG_PREFIX);
  const candidates = grouped ? claimable(tx, ctx.clock.now(), -1, current) : [current];
  const live = candidates.flatMap(command => {
    const entry = dueReminder(tx, command);
    if (!entry || !activeDevices(tx, entry.state.recipientUserId).some(d => d.notifyService === command.notifyService)) {
      supersede(command, !!entry);
      return [];
    }
    return [{ command, ...entry }];
  });
  const keys = grouped ? manualReminderGroups(tx, live.map(row => row.occ.id)) : null;
  const peers = live.filter(({ command, occ, slot, state }) => {
    const key = keys?.get(occ.id);
    return key && !slot.isSnooze && state.state === "active" &&
      manualTagFor(state.recipientUserId, key) === command.tag;
  });
  for (const row of live) {
    if (peers.includes(row)) continue;
    const { slot, occ, state, command } = row;
    const day = localDateOf(ctx.clock.now(), settings.timezone);
    // Rebuild links and labels, but never silently substitute a different deduction or
    // upgrade a review link. A retry of a downgraded payload must keep the review link.
    const allowed = offeredAction(slot.offeredActionsJson, ACTION_DONE);
    const original = allowed ? storedNotificationOffer(command.payloadJson) : null;
    const currentOffer = original?.doneDigest && original.slotId === slot.id && original.nonce === slot.nonce &&
      original.occurrenceId === occ.id && original.recipientUserId === state.recipientUserId
      ? quickDoneOffer(tx, occ, day) : null;
    const offer = currentOffer?.digest === original?.doneDigest ? currentOffer : null;
    const payload = buildNotifyPayload(tx, slot, state, occ, baseUrl, day, offer);
    const payloadJson = JSON.stringify(payload);
    if (grouped || (allowed && !offer)) {
      // Do not revoke a button already on another phone. Each tap also checks the
      // actual per-device payload, so this union cannot grant the downgraded copy Done.
      const siblingDone = allowed && tx.select({ json: haNotifyCommand.payloadJson }).from(haNotifyCommand)
        .where(and(eq(haNotifyCommand.slotId, slot.id), eq(haNotifyCommand.kind, "notify"),
          inArray(haNotifyCommand.state, ["sent", "claimed"]))).all()
        .some(row => storedNotificationOffer(row.json)?.actions.includes(ACTION_DONE));
      if (!siblingDone) tx.update(reminderSlot)
        .set({ offeredActionsJson: JSON.stringify(offeredActionIds(payload.data.actions)) })
        .where(eq(reminderSlot.id, slot.id)).run();
    }
    if (!grouped) return [{ ...command, payloadJson }];

    // A changed task (e.g. a booking) needs its own actions again. Returning it to
    // the queue also honours any outstanding clear for its individual tag.
    tx.update(haNotifyCommand).set({ tag: state.tag, payloadJson }).where(eq(haNotifyCommand.id, command.id)).run();
  }
  const first = peers[0];
  if (!first) return [];
  const payloadJson = JSON.stringify(buildManualPayload(current.tag, first.occ.title, peers.length,
    bodyFor(first.slot, first.state), baseUrl));
  return peers.map(({ command }) => ({ ...command, payloadJson }));
}

function abandonedAlertText(tx: Db, command: NotifyCommandRow) {
  const phone = tx.select({ label: userNotifyDevice.label }).from(userNotifyDevice)
    .where(eq(userNotifyDevice.notifyService, command.notifyService)).get()?.label || command.notifyService;
  if (command.kind === "clear") return {
    title: "An old task reminder may still be visible",
    body: `Home Assistant did not confirm clearing the reminder on ${phone}. If it is still there, dismiss it on the phone. You can mark this alert seen here.`,
  };
  const subject = command.tag.startsWith("vh:digest:") ? "Overdue task summary"
    : command.tag.startsWith(MANUAL_TAG_PREFIX) ? "Routine summary" : "Task reminder";
  return {
    title: `${subject} could not be confirmed`,
    body: `Home Assistant did not confirm the notification to ${phone} after ${command.attemptCount} attempts. Check the phone’s notification service in System settings.`,
  };
}

function reminderIsObsolete(tx: Db, command: NotifyCommandRow): boolean {
  if (command.kind === "clear") return false;
  if (command.tag.startsWith(MANUAL_TAG_PREFIX)) {
    // One alert represents the failed banner. Closing the first unit alone must
    // not hide a phone problem that still affects another member of that group.
    const failures = tx.select().from(haNotifyCommand).where(and(
      eq(haNotifyCommand.tag, command.tag), eq(haNotifyCommand.notifyService, command.notifyService),
      eq(haNotifyCommand.kind, "notify"), eq(haNotifyCommand.state, "abandoned"),
    )).all();
    return failures.every(row => memberIsObsolete(tx, row));
  }
  return memberIsObsolete(tx, command);
}

function memberIsObsolete(tx: Db, command: NotifyCommandRow): boolean {
  if (command.lastError === SUPERSEDED_COMMAND || command.lastError === "member_deactivated") return true;
  if (command.slotId === null && command.tag.startsWith("vh:digest:")) {
    return currentDigestPayload(tx, command) === null;
  }
  const recipient = tx.select({
    id: notificationRecipientState.id, userId: notificationRecipientState.recipientUserId,
    state: notificationRecipientState.state, task: maintenanceOccurrence.status,
  }).from(notificationRecipientState)
    .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, notificationRecipientState.occurrenceId))
    .where(command.tag.startsWith(MANUAL_TAG_PREFIX) && command.recipientStateId
      ? eq(notificationRecipientState.id, command.recipientStateId)
      : eq(notificationRecipientState.tag, command.tag)).get();
  if (!recipient || (command.recipientStateId !== null && command.recipientStateId !== recipient.id)) return false;
  if (recipient.task === "completed" || recipient.task === "skipped" || recipient.task === "cancelled" ||
      recipient.state === "cleared" || recipient.state === "suppressed") return true;
  if (!activeDevices(tx, recipient.userId).some(device => device.notifyService === command.notifyService)) return true;
  if (command.slotId === null) return false;
  const slot = tx.select({ state: reminderSlot.state }).from(reminderSlot)
    .where(and(eq(reminderSlot.id, command.slotId), eq(reminderSlot.recipientStateId, recipient.id))).get();
  return slot?.state === "snoozed" || slot?.state === "cancelled" || slot?.state === "superseded";
}

/** Revisit just the open command alerts. The ledger, attempts and acknowledged state are history. */
export function reconcileAbandonedNotificationAlerts(
  tx: Db, now: number, evidence?: "startup" | NotifyCommandRow,
): void {
  const accepted = typeof evidence === "object" ? evidence : undefined;
  const failures = tx.select({ alert: appAlert, command: haNotifyCommand }).from(appAlert)
    .innerJoin(haNotifyCommand, eq(haNotifyCommand.id, appAlert.entityId))
    .where(and(
      eq(appAlert.kind, "worker_outage"), isNull(appAlert.resolvedAtMs), eq(appAlert.entityTable, "ha_notify_command"),
      eq(appAlert.dedupeKey, sql`'notify_abandoned:' || ${haNotifyCommand.id}`),
      accepted && and(
        eq(haNotifyCommand.notifyService, accepted.notifyService), eq(haNotifyCommand.tag, accepted.tag),
        eq(haNotifyCommand.kind, accepted.kind), lt(appAlert.lastSeenAtMs, now),
        or(eq(haNotifyCommand.id, accepted.id), lt(haNotifyCommand.createdAtMs, accepted.createdAtMs)),
      ),
    )).all();
  for (const { alert, command } of failures) {
    // At startup only, check for a replacement accepted before this version was installed.
    // During normal operation the fenced send transaction passes its exact accepted command.
    const later = evidence === "startup" && tx.select({ id: haNotifyCommand.id }).from(haNotifyCommand)
      .where(and(
        eq(haNotifyCommand.kind, command.kind), eq(haNotifyCommand.notifyService, command.notifyService),
        eq(haNotifyCommand.tag, command.tag), eq(haNotifyCommand.state, "sent"),
        gt(haNotifyCommand.sentAtMs, alert.lastSeenAtMs), lte(haNotifyCommand.sentAtMs, now),
        or(eq(haNotifyCommand.id, command.id), gt(haNotifyCommand.createdAtMs, command.createdAtMs)),
      )).get();
    if (accepted || later || (command.state === "abandoned" && reminderIsObsolete(tx, command))) {
      tx.update(appAlert).set({ resolvedAtMs: now }).where(eq(appAlert.id, alert.id)).run();
    } else if (evidence === "startup" && command.state === "abandoned") {
      const copy = abandonedAlertText(tx, command);
      if (alert.title !== copy.title || alert.body !== copy.body) {
        tx.update(appAlert).set(copy).where(eq(appAlert.id, alert.id)).run();
      }
    }
  }
}

function settleSlot(
  tx: Db, ctx: DomainCtx, settings: HouseholdSettings, slotId: string, accepted?: NotifyCommandRow,
): boolean {
  const siblings = tx
    .select({
      state: haNotifyCommand.state, error: haNotifyCommand.lastError,
      sentAtMs: haNotifyCommand.sentAtMs, service: haNotifyCommand.notifyService,
    })
    .from(haNotifyCommand)
    .where(and(eq(haNotifyCommand.slotId, slotId), eq(haNotifyCommand.kind, "notify")))
    .all();
  const failures = siblings.filter(row => row.state === "abandoned" && row.error !== SUPERSEDED_COMMAND);
  if (failures.length) {
    // A reclaimed slot can have both an exhausted old service and a new phone. Only a fresh
    // acceptance for this recipient can settle it. Keep the failed commands and attempts intact.
    if (!accepted) return false;
    const recipient = dueReminder(tx, accepted)?.state.recipientUserId;
    if (!recipient) return false;
    const assigned = tx.select({ service: userNotifyDevice.notifyService, active: userNotifyDevice.isActive })
      .from(userNotifyDevice).where(eq(userNotifyDevice.userId, recipient)).all();
    if (!assigned.some(device => device.active && device.service === accepted.notifyService)) return false;
    if (failures.some(row => assigned.some(device => device.service === row.service))) return false;
  }
  const destinations = siblings.filter(row => row.state !== "abandoned");
  if (destinations.some((row) => row.state !== "sent")) return false;
  const sentAtMs = destinations.reduce<number | null>((latest, row) =>
    row.sentAtMs === null ? latest : Math.max(latest ?? row.sentAtMs, row.sentAtMs),
  null);
  if (sentAtMs !== null) return advanceSeriesAfterSend(tx, ctx, settings, slotId, "push", sentAtMs) !== null;

  // Every queued destination was retired. Let the next tick heal the slot using current
  // devices without recording a send or advancing the recipient's schedule.
  tx.update(reminderSlot)
    .set({ state: "failed", cancelReason: "notify_devices_changed" })
    .where(and(eq(reminderSlot.id, slotId), inArray(reminderSlot.state, [...SLOT_OPEN_STATES])))
    .run();
  return false;
}

export async function drainOutbox(input: DrainOutboxInput): Promise<DrainOutboxResult> {
  const { handle, clock, workerId, sender } = input;
  const db = handle.db;
  const limit = input.limit ?? 20;

  const stored = writeTx(db, (tx) => loadHousehold(tx));
  const settings: HouseholdSettings = { ...stored, ...input.settings };
  const ctx = ctxFor(clock, settings);

  const result: DrainOutboxResult = {
    ran: false,
    fence: null,
    attempted: 0,
    sent: 0,
    requeued: 0,
    abandoned: 0,
    reclaimed: 0,
    slotsSent: 0,
    order: [],
  };

  const fence = writeTx(db, (tx) =>
    acquireLease(
      tx,
      LEASE_OUTBOX_DRAIN,
      workerId,
      input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
      clock.now(),
    ),
  );
  if (fence === null) return result;
  result.ran = true;
  result.fence = fence;

  // A worker killed between claiming a command and finishing the HA call left it `claimed`; the
  // claim expiry is what lets this drain pick it up again (one more `delivery_attempt`, never a
  // second command).
  result.reclaimed = reclaimExpiredCommands(handle, clock.now());

  const batch = writeTx(db, (tx) => claimable(tx, clock.now(), limit));

  for (const { id, tag } of batch) {
    const now = clock.now();
    const claimed = writeTx(db, (tx) => {
      if (!holdsLease(tx, LEASE_OUTBOX_DRAIN, workerId, fence)) return [];
      const current = tx.select().from(haNotifyCommand).where(eq(haNotifyCommand.id, id)).get();
      if (!current || current.tag !== tag || current.state !== "queued" || (current.nextAttemptAtMs ?? 0) > now) return [];
      return currentCommands(tx, current, ctx, settings, result).map(command => {
        const attemptNo = command.attemptCount + 1;
        tx.update(haNotifyCommand).set({
          state: "claimed", claimedBy: workerId, claimFence: fence,
          claimExpiresAtMs: now + 120_000, attemptCount: attemptNo,
          // Preserve digestSlotIds in the catch-up ledger for future retries.
          ...(command.slotId ? { payloadJson: command.payloadJson } : {}),
        }).where(eq(haNotifyCommand.id, command.id)).run();
        tx.insert(deliveryAttempt).values({
          id: newId(), commandId: command.id, attemptNo, startedAtMs: now, workerId,
        }).onConflictDoNothing().run();
        return { ...command, attemptCount: attemptNo };
      });
    });
    const first = claimed[0];
    if (!first) continue;

    result.attempted += claimed.length;
    result.order.push(...claimed.map(command => command.id));

    let outcome: SendOutcome;
    let error: string | null = null;
    try {
      outcome = await sender(first);
    } catch (err) {
      outcome = "ha_error";
      error = err instanceof Error ? err.message : String(err);
    }

    const finishedAt = clock.now();
    let alerted = false;
    writeTx(db, (tx) => claimed.forEach(command => {
      const attemptNo = command.attemptCount;
      tx.update(deliveryAttempt)
        .set({ finishedAtMs: finishedAt, outcome: outcome satisfies DeliveryOutcome, error })
        .where(
          and(eq(deliveryAttempt.commandId, command.id), eq(deliveryAttempt.attemptNo, attemptNo)),
        )
        .run();

      // Fence check: a worker that lost the lease mid-flight must not write `sent`.
      const ownClaim = and(
        eq(haNotifyCommand.id, command.id),
        eq(haNotifyCommand.state, "claimed"),
        eq(haNotifyCommand.claimedBy, workerId),
        eq(haNotifyCommand.claimFence, fence),
        eq(haNotifyCommand.attemptCount, attemptNo),
      );
      if (!holdsLease(tx, LEASE_OUTBOX_DRAIN, workerId, fence)) {
        tx.update(haNotifyCommand)
          .set({ state: "queued", claimedBy: null, claimFence: null, claimExpiresAtMs: null })
          .where(ownClaim)
          .run();
        return;
      }

      if (outcome !== "accepted") {
        const abandon = attemptNo >= MAX_ATTEMPTS;
        const changed = tx.update(haNotifyCommand)
          .set({
            state: abandon ? "abandoned" : "queued",
            claimedBy: null,
            claimFence: null,
            claimExpiresAtMs: null,
            nextAttemptAtMs: abandon ? null : finishedAt + backoffFor(attemptNo),
            lastError: error ?? outcome,
          })
          .where(ownClaim)
          .run();
        if (changed.changes !== 1) return;
        if (abandon) {
          result.abandoned += 1;
          if (alerted) return;
          alerted = true;
          raiseAppAlert(tx, ctx, {
            kind: "worker_outage",
            severity: "error",
            ...abandonedAlertText(tx, command),
            dedupeKey: `notify_abandoned:${command.id}`,
            entityTable: "ha_notify_command",
            entityId: command.id,
          });
        } else {
          result.requeued += 1;
        }
        return;
      }

      const changed = tx.update(haNotifyCommand)
        .set({
          state: "sent",
          sentAtMs: finishedAt,
          claimedBy: null,
          claimFence: null,
          claimExpiresAtMs: null,
          nextAttemptAtMs: null,
          lastError: null,
        })
        .where(ownClaim)
        .run();
      if (changed.changes !== 1) return;
      result.sent += 1;
      reconcileAbandonedNotificationAlerts(tx, finishedAt, command);

      if (command.kind === "notify" && command.slotId !== null && settleSlot(tx, ctx, settings, command.slotId, command)) {
        result.slotsSent += 1;
      }
    }));
  }

  return result;
}

/**
 * Requeue commands whose claim expired (worker killed between claim and send), so the next drain
 * retries them exactly once more.
 */
export function reclaimExpiredCommands(handle: DbHandle, now: number): number {
  return writeTx(handle.db, (tx) =>
    tx
      .update(haNotifyCommand)
      .set({ state: "queued", claimedBy: null, claimFence: null, claimExpiresAtMs: null })
      .where(and(eq(haNotifyCommand.state, "claimed"), lte(haNotifyCommand.claimExpiresAtMs, now)))
      .run(),
  ).changes;
}

/** Mark a slot failed — used by the worker's janitor when its commands were abandoned. */
export function markSlotFailed(handle: DbHandle, slotId: string, reason: string): void {
  writeTx(handle.db, (tx) => {
    tx.update(reminderSlot)
      .set({ state: "failed", cancelReason: reason })
      .where(eq(reminderSlot.id, slotId))
      .run();
  });
}
