/**
 * Inbound HA notification actions (§4.7).
 *
 * Every event is recorded, accepted or not — `notification_action_event` is both the forensic log
 * and the replay guard. Nothing is trusted from the payload: the nonce identifies the slot, and
 * every field the phone asserts (`occurrenceId`, `recipientUserId`, `slotId`) is checked against
 * what the database says about that slot.
 *
 * Replay protection is two-layered and both layers matter:
 *  1. `ux_action_replay` — the *second* accepted `(nonce, action)` write fails at the database, and
 *     the handler turns that failure into `validation='duplicate'`, `applied_effect='noop'`;
 *  2. `completion.request_id = 'act:' + nonce` — even if layer 1 were bypassed by a race, the
 *     completion transaction returns the existing completion and deducts no stock twice.
 */
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { writeTx, type Db, type DbHandle } from "@/db/client";
import { newId } from "@/db/ids";
import { userNotifyDevice } from "@/db/schema/household";
import { completion, maintenanceOccurrence } from "@/db/schema/maintenance";
import {
  haNotifyCommand,
  notificationActionEvent,
  notificationRecipientState,
  reminderSlot,
  type ActionEffect,
  type ActionValidation,
} from "@/db/schema/notifications";
import {
  loadHousehold,
  snooze,
  type DomainCtx,
  type HouseholdSettings,
} from "../occurrence";
import { addDaysLocal, instantOf, localDateOf, type Clock } from "../time";
import { ACTION_DONE, ACTION_SNOOZE, offeredAction, quickDoneOffer, storedNotificationOffer } from "./payload";
import { raiseDoneReviewAlert } from "./alerts";
import { recipientsFor, type RecipientStateRow, type ReminderSlotRow } from "./recipients";

/** The `mobile_app_notification_action` event, already unwrapped by the HA listener. */
export interface NotificationActionEvent {
  /** `'vh_snooze'`, `'vh_done'`, … — exactly what HA reported. */
  action: string;
  /** The echoed `action_data`; untrusted, validated field by field. */
  actionData?: unknown;
  /** `event.data.device_name`, used only to detect the other user's phone. */
  deviceName?: string | null;
  haContextId?: string | null;
  /** The whole event, stored verbatim for forensics. */
  raw?: unknown;
}

export interface CompleteFromActionInput {
  occurrenceId: string;
  recipientUserId: string;
  /** `'act:' + nonce` — the idempotency key that makes a doubled tap one completion. */
  requestId: string;
}

/**
 * Whatever the completion module hands back. Deliberately structural and permissive: this file
 * only needs the id of the completion to link it from `notification_action_event`, and must not
 * import the completion module (which owns the stock ledger and would make the dependency
 * circular).
 */
export type CompleteFromActionOutcome =
  | { completionId?: string | null; completion?: { id: string } | null }
  | void
  | null;

export interface ActionDeps {
  /**
   * Performs the quick completion. Implemented by the completion module (it owns the stock ledger
   * and the idempotency probe); injected here so this file stays about validation.
   */
  completeFromAction?: (input: CompleteFromActionInput, gate: { tx: Db; ctx: DomainCtx }) => CompleteFromActionOutcome;
}

export interface HandleActionInput {
  handle: DbHandle;
  clock: Clock;
  event: NotificationActionEvent;
  deps?: ActionDeps;
  settings?: Partial<HouseholdSettings>;
}

export interface HandleActionResult {
  eventId: string;
  validation: ActionValidation;
  appliedEffect: ActionEffect | null;
  completionId: string | null;
}

const claims = z.object({
  v: z.number(),
  occurrenceId: z.string().min(1),
  recipientUserId: z.string().min(1),
  slotId: z.string().min(1),
  nonce: z.string().min(1),
}).partial();
type ParsedActionData = z.infer<typeof claims>;

function parseActionData(value: unknown): ParsedActionData {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  const parsed = claims.safeParse(value);
  return parsed.success ? parsed.data : {};
}

function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") return true;
  const message = err instanceof Error ? err.message : String(err);
  return message.includes("UNIQUE constraint failed");
}

/** Sentinel: the replay gate rejected this event, so the transaction must roll back. */
const DUPLICATE = Symbol("duplicate-action");

function isCurrentReminder(tx: Db, slot: ReminderSlotRow, state: RecipientStateRow): boolean {
  if (slot.state === "sent") {
    if (state.state !== "active" || state.nextSlotIndex !== slot.slotIndex + 1 ||
        state.lastSentAtMs !== slot.sentAtMs || state.lastSentSlotIndex !== slot.slotIndex) return false;
    // A newer slot may already be visible on one phone before the last sibling accepts it.
    return !tx.select({ id: reminderSlot.id }).from(reminderSlot)
      .innerJoin(haNotifyCommand, eq(haNotifyCommand.slotId, reminderSlot.id))
      .where(and(eq(reminderSlot.recipientStateId, state.id), inArray(reminderSlot.state, ["pending", "claimed"]),
        eq(haNotifyCommand.kind, "notify"), eq(haNotifyCommand.state, "sent"))).get();
  }
  // A phone can act while a second destination is still retrying this same slot.
  if (slot.state !== "claimed" && slot.state !== "pending") return false;
  return state.state === "active" ||
    (slot.isSnooze && state.state === "snoozed" && state.snoozedUntilMs === slot.scheduledAtMs);
}

function tryDone(tx: Db, ctx: DomainCtx, deps: ActionDeps | undefined, input: CompleteFromActionInput) {
  const record = deps?.completeFromAction;
  if (!record) return null;
  try {
    // Inside the replay transaction writeTx creates a savepoint. Never keep a partial
    // deduction if completion fails or the adapter returns no matching receipt.
    return writeTx(tx, inner => {
      const result = record(input, { tx: inner, ctx });
      const id = result && (result.completion?.id ?? result.completionId);
      const receipt = id && inner.select({ id: completion.id }).from(completion)
        .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.completionId, completion.id))
        .where(and(eq(completion.id, id), eq(completion.requestId, input.requestId),
          eq(completion.occurrenceId, input.occurrenceId), eq(maintenanceOccurrence.id, input.occurrenceId),
          eq(maintenanceOccurrence.status, "completed"), eq(completion.source, "notification_action"),
          eq(completion.recordedBy, input.recipientUserId), eq(completion.performedByUserId, input.recipientUserId)))
        .get();
      if (!receipt) throw new Error("Missing reminder receipt");
      return receipt.id;
    });
  } catch (error) {
    // Let the outer transaction handle storage failures. For a failed completion the
    // original tap is accounted for once and the member can review the open job.
    if (error instanceof Error && "code" in error && String(error.code).startsWith("SQLITE_")) throw error;
    return null;
  }
}

/**
 * Validate and apply one inbound action.
 *
 * The replay guard, recipient interaction, work, stock and final effect commit together.
 * The initial event remains available for diagnosis if the transaction cannot commit.
 */
export function handleNotificationAction(input: HandleActionInput): HandleActionResult {
  const { handle, clock, event } = input;
  const db = handle.db;
  const data = parseActionData(event.actionData);
  const nonce = data.nonce ?? null;
  const eventId = newId();

  // Pessimistic default: the row exists before anything is trusted.
  writeTx(db, (tx) => {
    tx.insert(notificationActionEvent)
      .values({
        id: eventId,
        receivedAtMs: clock.now(),
        haContextId: event.haContextId ?? null,
        nonce,
        action: event.action,
        rawJson: JSON.stringify(event.raw ?? event),
        claimedOccurrenceId: data.occurrenceId ?? null,
        claimedRecipientUserId: data.recipientUserId ?? null,
        claimedSlotId: data.slotId ?? null,
        sourceDeviceName: event.deviceName ?? null,
        validation: "malformed",
      })
      .run();
  });

  try {
    return writeTx(db, (tx) => {
      const settings = { ...loadHousehold(tx), ...input.settings };
      const now = clock.now();
      const outcome = validateAndApply(tx, { clock: { now: () => now }, settings, deps: input.deps },
        eventId, event, data, nonce);
      const { validation, effect: appliedEffect, completionId = null } = outcome;
      tx.update(notificationActionEvent)
        .set({ validation, appliedEffect, completionId, processedAtMs: now })
        .where(eq(notificationActionEvent.id, eventId)).run();
      return { eventId, validation, appliedEffect, completionId };
    });
  } catch (err) {
    if (err !== DUPLICATE) throw err;
    writeTx(db, tx => tx.update(notificationActionEvent)
      .set({ validation: "duplicate", appliedEffect: "noop", processedAtMs: clock.now() })
      .where(eq(notificationActionEvent.id, eventId)).run());
    return { eventId, validation: "duplicate", appliedEffect: "noop", completionId: null };
  }
}

function validateAndApply(
  tx: Db,
  env: { clock: Clock; settings: HouseholdSettings; deps?: ActionDeps },
  eventId: string,
  event: NotificationActionEvent,
  data: ParsedActionData,
  nonce: string | null,
): {
  validation: ActionValidation;
  effect: ActionEffect;
  completionId?: string;
} {
  const { clock, settings } = env;
  const now = clock.now();
  const reject = (validation: ActionValidation) => ({ validation, effect: "noop" as ActionEffect });

  if (nonce === null || data.v !== 1) return reject("malformed");

  const slot = tx.select().from(reminderSlot).where(eq(reminderSlot.nonce, nonce)).all()[0];
  if (!slot) return reject("unknown_nonce");

  const state = tx
    .select()
    .from(notificationRecipientState)
    .where(eq(notificationRecipientState.id, slot.recipientStateId))
    .all()[0];
  if (!state) return reject("unknown_nonce");

  if (state.recipientUserId !== data.recipientUserId) return reject("wrong_recipient");
  if (state.occurrenceId !== data.occurrenceId) return reject("wrong_recipient");
  if (slot.id !== data.slotId) return reject("malformed");

  if (!offeredAction(slot.offeredActionsJson, event.action)) return reject("action_not_offered");

  const occ = tx
    .select()
    .from(maintenanceOccurrence)
    .where(eq(maintenanceOccurrence.id, state.occurrenceId))
    .all()[0];
  if (!occ) return reject("occurrence_closed");
  // A stale tap after somebody already completed the task is a no-op, which is the correct
  // failure mode for a notification that could not be cleared while HA was down.
  if (occ.status !== "pending" && occ.status !== "due") {
    return reject(hasAcceptance(tx, nonce, event.action) ? "duplicate" : "occurrence_closed");
  }

  if (state.state === "suppressed" || state.state === "cleared" ||
      !recipientsFor(tx, occ).includes(state.recipientUserId)) return reject("wrong_recipient");

  // A phone can leave the household or be replaced while its notification is still visible.
  // Nonces are shared by the recipient's phones. Only a still-assigned destination for
  // this very send can act. An optional device name can narrow that set, never grant access.
  const sent = tx.select({ service: haNotifyCommand.notifyService, created: haNotifyCommand.createdAtMs,
    sentAtMs: haNotifyCommand.sentAtMs, payload: haNotifyCommand.payloadJson })
    .from(haNotifyCommand).where(and(eq(haNotifyCommand.slotId, slot.id),
      eq(haNotifyCommand.recipientStateId, state.id), eq(haNotifyCommand.kind, "notify"),
      eq(haNotifyCommand.state, "sent"))).all();
  const phones = tx.select().from(userNotifyDevice).all();
  const current = phones.filter(phone => phone.userId === state.recipientUserId && phone.isActive &&
    sent.some(row => row.service === phone.notifyService && row.created >= phone.createdAtMs));
  const named = event.deviceName ? phones.filter(phone => phone.haDeviceName === event.deviceName) : [];
  if (!current.length) return reject("device_mismatch");
  if (named.length) {
    if (named.length !== 1 || !named[0] || !current.includes(named[0])) return reject("device_mismatch");
  } else if (sent.some(row => !current.some(phone => phone.notifyService === row.service))) {
    // When the sender cannot be identified, a retired copy may still have the shared nonce.
    return reject("device_mismatch");
  }
  // Slots are normally created a week ahead. Only a confirmed send starts the action window.
  // An unidentified phone cannot borrow a later expiry or an action from a sibling device.
  const sources = named.length ? sent.filter(row => row.service === named[0]!.notifyService) : sent;
  if (!sources.length) return reject("device_mismatch");
  if (sources.some(row => row.sentAtMs === null || now - row.sentAtMs > settings.actionTtlDays * 86_400_000)) {
    return reject("expired");
  }
  // A retry can downgrade an action to review. Only the exact stored payload for this
  // destination proves which buttons were sent. Ignore any offer details from the phone.
  const offers = sources.map(row => storedNotificationOffer(row.payload));
  if (offers.some(offer => !offer || offer.slotId !== slot.id || offer.nonce !== nonce ||
      offer.occurrenceId !== occ.id || offer.recipientUserId !== state.recipientUserId ||
      !offer.actions.includes(event.action))) return reject("action_not_offered");

  // ---- the replay gate. This UPDATE is the atomic guard; a UNIQUE failure rolls everything back.
  try {
    tx.update(notificationActionEvent)
      .set({ validation: "accepted", processedAtMs: now })
      .where(eq(notificationActionEvent.id, eventId))
      .run();
  } catch (err) {
    if (isUniqueViolation(err)) throw DUPLICATE;
    throw err;
  }

  const ctx: DomainCtx = {
    clock,
    tz: settings.timezone,
    actorUserId: state.recipientUserId,
    actorKind: "ha",
  };

  // The closest thing to "delivered" we ever observe.
  tx.update(notificationRecipientState)
    .set({ interactedAtMs: state.interactedAtMs ?? now, updatedAtMs: now })
    .where(eq(notificationRecipientState.id, state.id))
    .run();

  const currentReminder = occ.status === "due" && state.anchorDate === occ.dueDate &&
    isCurrentReminder(tx, slot, state);
  if (event.action === ACTION_SNOOZE && currentReminder) {
    const until = instantOf(
      addDaysLocal(localDateOf(now, settings.timezone), 1),
      settings.deliveryTime,
      settings.timezone,
    );
    const effect = snooze(tx, ctx, occ.id, state.recipientUserId, until) ? "snoozed" : "noop";
    return { validation: "accepted", effect };
  }

  if (event.action === ACTION_DONE) {
    const offer = currentReminder ? quickDoneOffer(tx, occ, localDateOf(now, ctx.tz)) : null;
    if (offer && offers.every(sentOffer => sentOffer?.doneDigest === offer.digest)) {
      const completionId = tryDone(tx, ctx, env.deps, {
        occurrenceId: occ.id, recipientUserId: state.recipientUserId, requestId: `act:${nonce}`,
      });
      if (completionId) return { validation: "accepted", effect: "completed", completionId };
    }
    // Only validated, non-duplicate taps can raise a review. A failed tap cannot silently
    // become a real completion if an old notification is redelivered after a stock change.
    raiseDoneReviewAlert(tx, ctx, occ);
  }

  return { validation: "accepted", effect: "noop" };
}

/** Has this `(nonce, action)` already been accepted? Cheap pre-check for the HA listener. */
export function alreadyAccepted(handle: DbHandle, nonce: string, action: string): boolean {
  return hasAcceptance(handle.db, nonce, action);
}

function hasAcceptance(tx: Db, nonce: string, action: string): boolean {
  return (
    tx.select({ id: notificationActionEvent.id })
      .from(notificationActionEvent)
      .where(
        and(
          eq(notificationActionEvent.nonce, nonce),
          eq(notificationActionEvent.action, action),
          eq(notificationActionEvent.validation, "accepted"),
        ),
      )
      .all().length > 0
  );
}
