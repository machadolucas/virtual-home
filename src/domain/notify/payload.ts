/**
 * Notification payloads, the tag scheme, and the `Done`-vs-`Complete…` decision (§4.6).
 *
 * The tag (`vh:occ:<occurrenceId>:<recipientUserId>`) is stable for the whole life of an
 * occurrence, which is what makes week 3's reminder *replace* week 2's on the phone instead of
 * stacking, and what makes a `clear` command idempotent.
 *
 * The slot records the allowed buttons. Each individual command also records which work and
 * deductions its Done button offered, so a retry or tap can check the original terms.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { equipmentDirectoryLocationId } from "@/db/equipmentLocation";
import { location } from "@/db/schema/model";
import { asset, system } from "@/db/schema/assets";
import { conditionEpisode, conditionRule } from "@/db/schema/ha";
import { part, partLot } from "@/db/schema/inventory";
import { maintenancePlan } from "@/db/schema/maintenance";
import { procedureChecklistItem } from "@/db/schema/procedures";
import { formatMilli, formatQuantity } from "@/features/inventory/units";
import { canRecordFromToday } from "@/features/maintenance/grouping";
import { completionStock, expectedMaterialsFor } from "../inventory";
import type { OccurrenceRow } from "../occurrence";
import { daysBetweenLocal, type LocalDate } from "../time";
import type { RecipientStateRow, ReminderSlotRow } from "./recipients";

export const NOTIFY_GROUP = "virtual-home-maintenance";
export const NOTIFY_THREAD_ID = "virtual-home";

export const ACTION_SNOOZE = "vh_snooze";
export const ACTION_DONE = "vh_done";
export const ACTION_URI = "URI";

export interface HaNotifyAction {
  action: string;
  title: string;
  uri?: string;
}

export interface HaNotifyActionData {
  v: 1;
  occurrenceId: string;
  recipientUserId: string;
  slotId: string;
  nonce: string;
}

export interface HaNotifyPayload {
  /** Stored with the command only. The HA adapter strips this before transport. */
  doneDigest?: string;
  title: string;
  message: string;
  data: {
    tag: string;
    url: string;
    group: string;
    push: { "thread-id": string };
    actions: HaNotifyAction[];
    action_data: HaNotifyActionData;
  };
}

const MONTH_ABBR = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** `'2027-01-04'` → `'4 Jan'`. Notification bodies are read at a glance, not parsed. */
export function shortDate(d: LocalDate): string {
  const [, month, day] = d.split("-");
  const monthIndex = Number(month) - 1;
  return `${Number(day)} ${MONTH_ABBR[monthIndex] ?? month}`;
}

/**
 * Body wording (§4.5 rule 8): "Due today" for slot 0, "Overdue by N days" for later slots, and
 * the consolidated wording when one send stands for several missed reminders.
 */
export function bodyFor(slot: ReminderSlotRow, state: RecipientStateRow): string {
  if (slot.consolidatedCount > 1) {
    return `Overdue since ${shortDate(state.anchorDate)} · ${slot.consolidatedCount} reminders while offline`;
  }
  if (slot.slotIndex === 0) return "Due today";
  const days = daysBetweenLocal(state.anchorDate, slot.scheduledLocalDate);
  return `Overdue by ${days} ${days === 1 ? "day" : "days"}`;
}

export interface QuickDoneOffer {
  digest: string;
  summary: string | null;
}

/** Recompute inside the caller's transaction on enqueue, before transport and on tap.
 * Bind the work and the deductions, leaving unrelated changes in shelf balance harmless.
 */
export function quickDoneOffer(tx: Db, occ: OccurrenceRow, day: LocalDate): QuickDoneOffer | null {
  if (occ.status !== "due" || occ.dueDate > day || occ.blockedReason !== null || occ.serviceBookingId !== null) return null;

  if (occ.planId !== null) {
    const plan = tx.select({ status: maintenancePlan.status, professional: maintenancePlan.requiresProfessional })
      .from(maintenancePlan).where(eq(maintenancePlan.id, occ.planId)).get();
    if (plan?.status !== "active" || plan.professional) return null;
  }
  const target = reminderTarget(tx, occ);
  if (target && !target.active) return null;

  if (occ.procedureVersionId && tx.select({ id: procedureChecklistItem.id }).from(procedureChecklistItem)
    .where(and(eq(procedureChecklistItem.versionId, occ.procedureVersionId),
      isNotNull(procedureChecklistItem.requiresValue))).get()) return null;

  // A recovered episode leaves an open task for review. A later low reading may have
  // reused that task, so check the active episode by occurrence and bind its identity.
  let episodeId: string | null = null;
  if (occ.source === "condition") {
    if (!occ.conditionRuleId) return null;
    const episodes = tx.select({ id: conditionEpisode.id }).from(conditionEpisode)
      .innerJoin(conditionRule, eq(conditionRule.id, conditionEpisode.ruleId))
      .where(and(eq(conditionEpisode.occurrenceId, occ.id), eq(conditionRule.id, occ.conditionRuleId),
        eq(conditionRule.enabled, true), isNull(conditionEpisode.closedAtMs))).limit(2).all();
    if (episodes.length !== 1) return null;
    episodeId = episodes[0]!.id;
  }

  // Completion records optional lines with zero used. Only required lines leave the shelf.
  const materials = expectedMaterialsFor(tx, occ);
  const required = materials.filter(line => line.isRequired);
  if (required.length > 3 || (occ.source === "condition" && !required.length)) return null;
  const parts = required.length ? tx.select().from(part).where(inArray(part.id, required.map(line => line.partId))).all() : [];
  const deductions = [];
  const labels: string[] = [];
  const names = new Set<string>();
  for (const { partId, qtyMilli } of required) {
    const item = parts.find(row => row.id === partId);
    if (!item || item.archivedAtMs !== null || item.isKit || item.stockMode !== "stocked" ||
        !Number.isSafeInteger(qtyMilli) || qtyMilli <= 0 ||
        (item.trackingMode === "discrete" && qtyMilli % 1000 !== 0)) return null;
    const name = item.name.trim();
    if (!name || /[\r\n]/.test(name) || names.has(name.toLowerCase())) return null;
    names.add(name.toLowerCase());
    const stock = completionStock(tx, item, qtyMilli, day);
    if (stock.availableMilli < qtyMilli) return null;
    if (item.tracksLots) {
      const lots = tx.select().from(partLot).where(and(eq(partLot.partId, partId), eq(partLot.isOpen, true))).limit(2).all();
      const lot = lots[0];
      if (lots.length !== 1 || !lot || lot.id !== stock.lotId ||
          (lot.openedOn && lot.openedOn > day) || (lot.expiresOn && lot.expiresOn < day)) return null;
    }
    deductions.push([partId, name, item.unit, item.trackingMode, item.tracksLots, stock.lotId, stock.lotLabel]);
    const amount = item.unit === "pcs" ? `${formatMilli(qtyMilli)} ×` : formatQuantity(qtyMilli, item.unit);
    labels.push(`${amount} ${name}${stock.lotLabel ? ` (${stock.lotLabel})` : ""}`);
  }
  const summary = labels.length ? `Done deducts ${labels.join(", ")}` : null;
  if (summary && (summary.length > 96 || /[\r\n]/.test(summary))) return null;
  const digest = createHash("sha256").update(JSON.stringify([
    "done-v1", occ.id, occ.updatedAtMs, occ.title, occ.source, occ.dueDate, occ.planId,
    occ.assetId, occ.systemId, occ.locationId, target?.label, occ.procedureVersionId,
    occ.assignmentMode, occ.assigneeUserId, occ.conditionRuleId, episodeId, materials, deductions,
  ])).digest("hex");
  return { digest, summary };
}

export function allowQuickDone(tx: Db, occ: OccurrenceRow, day: LocalDate): boolean {
  return quickDoneOffer(tx, occ, day) !== null;
}

const storedOffer = z.object({
  doneDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  data: z.object({
    actions: z.array(z.object({ action: z.string() })),
    action_data: z.object({
      v: z.literal(1),
      occurrenceId: z.string().min(1),
      recipientUserId: z.string().min(1),
      slotId: z.string().min(1),
      nonce: z.string().min(1),
    }),
  }),
});

/** Only the worker's persisted copy establishes the offer. Older reminders still support snooze. */
export function storedNotificationOffer(payloadJson: string) {
  try {
    const parsed = storedOffer.safeParse(JSON.parse(payloadJson));
    if (!parsed.success) return null;
    const { actions, action_data: data } = parsed.data.data;
    const ids = offeredActionIds(actions);
    return {
      ...data,
      actions: ids,
      doneDigest: ids.includes(ACTION_DONE) ? parsed.data.doneDigest ?? null : null,
    };
  } catch {
    return null;
  }
}

export function storedDoneDigest(payloadJson: string): string | null {
  return storedNotificationOffer(payloadJson)?.doneDigest ?? null;
}

export function offeredAction(json: string | null, action: string): boolean {
  if (!json || (action !== ACTION_DONE && action !== ACTION_SNOOZE)) return false;
  try {
    const offered: unknown = JSON.parse(json);
    return Array.isArray(offered) && offered.includes(action);
  } catch {
    return false;
  }
}

/** The actions offered on a notification, in the order the phone shows them. */
export function decideActions(
  occ: OccurrenceRow, baseUrl: string, quickDone: boolean,
  canRecord = canRecordFromToday({ ...occ, target: { active: true } }, occ.dueDate),
): HaNotifyAction[] {
  const actions: HaNotifyAction[] = [
    { action: ACTION_URI, title: "Open", uri: `${baseUrl}/tasks/${encodeURIComponent(occ.id)}` },
    { action: ACTION_SNOOZE, title: "Snooze 1 day" },
  ];
  if (quickDone) actions.push({ action: ACTION_DONE, title: "Done" });
  else if (canRecord) actions.push({
    action: ACTION_URI, title: "Complete…", uri: `${baseUrl}/tasks/${encodeURIComponent(occ.id)}?view=record-work`,
  });
  return actions;
}

/** The action ids stored in `reminder_slot.offered_actions_json`. */
export function offeredActionIds(actions: { action: string }[]): string[] {
  return [...new Set(actions.map((a) => a.action))];
}

/** Keep the same active-target rules as the task screen and avoid repeating names in the title. */
function reminderTarget(tx: Db, occ: OccurrenceRow) {
  const title = occ.title.toLowerCase();
  function label(...names: (string | null | undefined)[]) {
    return [...new Set(names.filter(name => name && !title.includes(name.toLowerCase())))].join(" · ") || null;
  }
  if (occ.assetId) {
    const row = tx.select({
      name: asset.name, room: location.name, assigned: asset.locationId, kind: location.kind,
      status: asset.status, replacement: asset.replacedByAssetId,
    }).from(asset).leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
      .where(eq(asset.id, occ.assetId)).get();
    // A reference floor can contain an outdoor marker. Only a verified room is safe
    // to use as an automatic location in the reminder and the corresponding offer.
    const room = row?.assigned || row?.kind === "room" ? row?.room : null;
    return { active: row?.status === "installed" && !row.replacement, label: label(row?.name, room) };
  }
  if (occ.systemId) {
    const row = tx.select({ name: system.name, status: system.status }).from(system).where(eq(system.id, occ.systemId)).get();
    return { active: row?.status === "active", label: label(row?.name) };
  }
  if (occ.locationId) {
    const row = tx.select({ name: location.name }).from(location).where(eq(location.id, occ.locationId)).get();
    return { active: !!row, label: label(row?.name) };
  }
  return null;
}

export function equipmentLabel(tx: Db, occ: OccurrenceRow): string | null {
  return reminderTarget(tx, occ)?.label ?? null;
}

/** The stored command for one reminder, including its private offer fingerprint. */
export function buildNotifyPayload(
  tx: Db,
  slot: ReminderSlotRow,
  state: RecipientStateRow,
  occ: OccurrenceRow,
  baseUrl: string,
  day: LocalDate,
  offer: QuickDoneOffer | null,
): HaNotifyPayload {
  const target = reminderTarget(tx, occ);
  return {
    ...(offer && { doneDigest: offer.digest }),
    title: occ.title,
    message: [offer?.summary, target?.label, bodyFor(slot, state)].filter(Boolean).join(" · "),
    data: {
      tag: state.tag,
      url: `${baseUrl}/tasks/${encodeURIComponent(occ.id)}`,
      group: NOTIFY_GROUP,
      push: { "thread-id": NOTIFY_THREAD_ID },
      actions: decideActions(occ, baseUrl, offer !== null, canRecordFromToday({ ...occ, target }, day)),
      action_data: {
        v: 1,
        occurrenceId: occ.id,
        recipientUserId: state.recipientUserId,
        slotId: slot.id,
        nonce: slot.nonce,
      },
    },
  };
}

/** `{ message: 'clear_notification', data: { tag } }` — the only payload a clear needs. */
export function buildClearPayload(tag: string): { message: string; data: { tag: string } } {
  return { message: "clear_notification", data: { tag } };
}

/**
 * The catch-up digest (§4.5 rule 5): after an outage, one push saying "5 tasks are overdue" beats
 * five separate ones. Every underlying slot is still advanced, so the weekly rhythm continues.
 */
export function buildDigestPayload(
  userId: string,
  count: number,
  baseUrl: string,
): { title: string; message: string; data: Record<string, unknown> } {
  return {
    title: "Maintenance catch-up",
    message: digestMessage(count),
    data: {
      tag: `vh:digest:${userId}`,
      url: `${baseUrl}/today?scope=mine`,
      group: NOTIFY_GROUP,
      push: { "thread-id": NOTIFY_THREAD_ID },
      actions: [{ action: ACTION_URI, title: "Open", uri: `${baseUrl}/today?scope=mine` }],
    },
  };
}

export function digestMessage(count: number): string {
  return `${count} ${count === 1 ? "task is" : "tasks are"} overdue`;
}

/** A summary never contains an individual nonce or an action that can change multiple units. */
export function buildManualPayload(
  tag: string, title: string, count: number, when: string, baseUrl: string,
) {
  const url = `${baseUrl}/today?scope=mine`;
  return {
    title,
    message: `${count} ${count === 1 ? "unit" : "units"} · ${when}`,
    data: {
      tag, url, group: NOTIFY_GROUP, push: { "thread-id": NOTIFY_THREAD_ID },
      actions: [{ action: ACTION_URI, title: "Review", uri: url }],
    },
  };
}
