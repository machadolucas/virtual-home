/**
 * `app_alert` writes, with the de-duplication the partial unique index expects: re-raising an
 * unresolved alert bumps `last_seen_at_ms`/`seen_count` instead of creating noise.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { newId } from "@/db/ids";
import { userNotifyDevice } from "@/db/schema/household";
import { appAlert, type AppAlertKind, type AppAlertSeverity } from "@/db/schema/inventory";
import type { DomainCtx, OccurrenceRow } from "../occurrence";
import { equipmentLabel } from "./payload";

export interface RaiseAlertInput {
  kind: AppAlertKind;
  severity: AppAlertSeverity;
  title: string;
  body?: string;
  dedupeKey: string;
  entityTable?: string;
  entityId?: string;
  /** A distinct user action needs attention again, even if a previous attempt was seen. */
  refreshOnRepeat?: boolean;
}

/** Raise (or re-observe) an in-app alert. Returns the alert id. */
export function raiseAppAlert(tx: Db, ctx: DomainCtx, input: RaiseAlertInput): string {
  const now = ctx.clock.now();
  const existing = tx
    .select()
    .from(appAlert)
    .where(and(eq(appAlert.dedupeKey, input.dedupeKey), isNull(appAlert.resolvedAtMs)))
    .all()[0];
  if (existing) {
    tx.update(appAlert)
      .set({
        lastSeenAtMs: now,
        seenCount: sql`${appAlert.seenCount} + 1`,
        ...(input.refreshOnRepeat && {
          title: input.title, body: input.body ?? null, acknowledgedBy: null, acknowledgedAtMs: null,
        }),
      })
      .where(eq(appAlert.id, existing.id))
      .run();
    return existing.id;
  }
  const id = newId();
  tx.insert(appAlert)
    .values({
      id,
      kind: input.kind,
      severity: input.severity,
      entityTable: input.entityTable ?? null,
      entityId: input.entityId ?? null,
      title: input.title,
      body: input.body ?? null,
      dedupeKey: input.dedupeKey,
      firstSeenAtMs: now,
      lastSeenAtMs: now,
      seenCount: 1,
    })
    .run();
  return id;
}

function doneReviewKey(occurrenceId: string): string {
  return `notify_done_review:${occurrenceId}`;
}

/** Call only after the replay gate. Each accepted tap is a separate attempt to record work. */
export function raiseDoneReviewAlert(tx: Db, ctx: DomainCtx, occ: OccurrenceRow): string | null {
  if (occ.status !== "due" && occ.status !== "pending") return null;
  const target = equipmentLabel(tx, occ);
  return raiseAppAlert(tx, ctx, {
    kind: "worker_outage",
    severity: "warning",
    title: ["Work wasn’t recorded", occ.title, target].filter(Boolean).join(" · "),
    body: "Tapping Done on the reminder left this task open. Review the details and record the work if it’s finished.",
    entityTable: "maintenance_occurrence",
    entityId: occ.id,
    dedupeKey: doneReviewKey(occ.id),
    refreshOnRepeat: true,
  });
}

export function resolveDoneReviewAlert(tx: Db, ctx: DomainCtx, occurrenceId: string): void {
  tx.update(appAlert).set({ resolvedAtMs: ctx.clock.now() })
    .where(and(
      eq(appAlert.dedupeKey, doneReviewKey(occurrenceId)),
      eq(appAlert.kind, "worker_outage"),
      eq(appAlert.entityTable, "maintenance_occurrence"),
      eq(appAlert.entityId, occurrenceId),
      isNull(appAlert.resolvedAtMs),
    )).run();
}

/** Close the current outage when an enabled phone exists. Without a recipient, reconcile older alerts. */
export function resolveMissingNotifyDeviceAlerts(tx: Db, ctx: DomainCtx, recipientUserId?: string): void {
  const enabledRecipients = tx.select({ userId: userNotifyDevice.userId })
    .from(userNotifyDevice)
    .where(and(
      eq(userNotifyDevice.isActive, true),
      recipientUserId === undefined ? undefined : eq(userNotifyDevice.userId, recipientUserId),
    ));
  tx.update(appAlert)
    .set({ resolvedAtMs: ctx.clock.now() })
    .where(and(
      eq(appAlert.kind, "notify_device_missing"),
      eq(appAlert.entityTable, "user"),
      isNull(appAlert.resolvedAtMs),
      inArray(appAlert.entityId, enabledRecipients),
    ))
    .run();
}
