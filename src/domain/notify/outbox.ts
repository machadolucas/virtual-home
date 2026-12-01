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
import { and, asc, eq, inArray, isNull, lte, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { writeTx, type Db, type DbHandle } from "@/db/client";
import { newId } from "@/db/ids";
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
import type { Clock } from "../time";
import { raiseAppAlert } from "./alerts";
import { DEFAULT_LEASE_TTL_MS, LEASE_OUTBOX_DRAIN, acquireLease, holdsLease } from "./lease";
import { digestMessage } from "./payload";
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
function claimable(tx: Db, now: number, limit: number): NotifyCommandRow[] {
  const pendingClear = alias(haNotifyCommand, "pending_clear");
  return tx
    .select()
    .from(haNotifyCommand)
    .where(
      and(
        eq(haNotifyCommand.state, "queued"),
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

function dueReminderRecipient(tx: Db, command: NotifyCommandRow): string | null {
  if (command.kind !== "notify" || command.slotId === null) return null;
  return tx.select({ userId: notificationRecipientState.recipientUserId }).from(reminderSlot)
    .innerJoin(notificationRecipientState, eq(notificationRecipientState.id, reminderSlot.recipientStateId))
    .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, notificationRecipientState.occurrenceId))
    .where(and(
      eq(reminderSlot.id, command.slotId),
      inArray(reminderSlot.state, [...SLOT_OPEN_STATES]),
      eq(notificationRecipientState.tag, command.tag),
      inArray(notificationRecipientState.state, [...LIVE_RECIPIENT_STATES]),
      eq(maintenanceOccurrence.status, "due"),
      eq(notificationRecipientState.anchorDate, maintenanceOccurrence.dueDate),
    ))
    .get()?.userId ?? null;
}

/**
 * Catch-up digests contain no action nonce. Recent commands retain their source slots so each
 * retry can reflect the work that still belongs to this recipient. Older commands carry only a
 * link and a count, so they can be sent with generic copy while overdue work exists.
 */
function currentDigestPayload(tx: Db, command: NotifyCommandRow): string | null {
  const prefix = "vh:digest:";
  const userId = command.tag.slice(prefix.length);
  if (!activeDevices(tx, userId).some((device) => device.notifyService === command.notifyService)) return null;

  let stored: unknown;
  try {
    stored = JSON.parse(command.payloadJson);
  } catch {
    // Let the sender account for a damaged payload through its usual failed-attempt path.
    return command.payloadJson;
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return command.payloadJson;
  const { digestSlotIds, ...payload } = stored as Record<string, unknown>;
  const dueForRecipient = and(
    eq(notificationRecipientState.recipientUserId, userId),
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
  if (!Array.isArray(digestSlotIds) || !digestSlotIds.every((id) => typeof id === "string")) return null;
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
  return count > 0 ? JSON.stringify({ ...payload, message: digestMessage(count) }) : null;
}

function currentPayload(tx: Db, command: NotifyCommandRow, recipient: string | null): string | null {
  if (command.kind === "clear") return command.payloadJson;
  if (command.slotId === null && command.tag.startsWith("vh:digest:")) {
    return currentDigestPayload(tx, command);
  }
  return recipient !== null && activeDevices(tx, recipient).some((device) =>
    device.notifyService === command.notifyService,
  ) ? command.payloadJson : null;
}

function settleSlot(tx: Db, ctx: DomainCtx, settings: HouseholdSettings, slotId: string): boolean {
  const siblings = tx
    .select({ state: haNotifyCommand.state, error: haNotifyCommand.lastError, sentAtMs: haNotifyCommand.sentAtMs })
    .from(haNotifyCommand)
    .where(and(eq(haNotifyCommand.slotId, slotId), eq(haNotifyCommand.kind, "notify")))
    .all();
  const destinations = siblings.filter((row) => row.state !== "abandoned" || row.error !== SUPERSEDED_COMMAND);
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

  for (const { id } of batch) {
    const now = clock.now();
    const command = writeTx(db, (tx) => {
      if (!holdsLease(tx, LEASE_OUTBOX_DRAIN, workerId, fence)) return null;
      const current = tx.select().from(haNotifyCommand).where(eq(haNotifyCommand.id, id)).get();
      if (!current || current.state !== "queued") return null;
      const recipient = dueReminderRecipient(tx, current);
      const payloadJson = currentPayload(tx, current, recipient);
      if (payloadJson === null) {
        tx.update(haNotifyCommand)
          .set({ state: "abandoned", nextAttemptAtMs: null, lastError: SUPERSEDED_COMMAND })
          .where(eq(haNotifyCommand.id, id))
          .run();
        if (recipient !== null && current.slotId !== null && settleSlot(tx, ctx, settings, current.slotId)) {
          result.slotsSent += 1;
        }
        return null;
      }
      const attemptNo = current.attemptCount + 1;
      tx.update(haNotifyCommand)
        .set({
          state: "claimed",
          claimedBy: workerId,
          claimFence: fence,
          claimExpiresAtMs: now + 120_000,
          attemptCount: attemptNo,
        })
        .where(eq(haNotifyCommand.id, id))
        .run();
      tx.insert(deliveryAttempt)
        .values({
          id: newId(),
          commandId: id,
          attemptNo,
          startedAtMs: now,
          workerId,
        })
        .onConflictDoNothing()
        .run();
      return { ...current, payloadJson, attemptCount: attemptNo };
    });
    if (!command) continue;
    const attemptNo = command.attemptCount;

    result.attempted += 1;
    result.order.push(command.id);

    let outcome: SendOutcome;
    let error: string | null = null;
    try {
      outcome = await sender(command);
    } catch (err) {
      outcome = "ha_error";
      error = err instanceof Error ? err.message : String(err);
    }

    const finishedAt = clock.now();
    writeTx(db, (tx) => {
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
          raiseAppAlert(tx, ctx, {
            kind: "worker_outage",
            severity: "error",
            title: "Notification could not be delivered",
            body: `Gave up on ${command.kind} command after ${attemptNo} attempts (${outcome})`,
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

      if (command.kind === "notify" && command.slotId !== null && settleSlot(tx, ctx, settings, command.slotId)) {
        result.slotsSent += 1;
      }
    });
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
