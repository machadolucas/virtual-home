import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset } from "@/db/schema/assets";
import { attachmentLink } from "@/db/schema/attachments";
import { maintenanceOccurrence as occ, maintenancePlan as plan, planFileCitation as file } from "@/db/schema/maintenance";
import { productKey } from "@/domain/productKey";

function hash(fields: unknown[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/**
 * Group by the *work*, never a similar-sounding title or equipment name. An ambiguous
 * duplicate plan for a unit disqualifies the whole set. Callers apply the viewer's scope,
 * snooze and delivery window, and decide whether there are enough peers to show a group.
 */
export function manualReminderGroups(db: Db, occurrenceIds: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (!occurrenceIds.length) return result;
  const rows = db.select({
    id: occ.id, unit: asset.id, make: asset.manufacturer, model: asset.modelName,
    title: occ.title, file: file.attachmentId, page: file.page, due: occ.dueDate,
    kind: plan.scheduleKind, recurrence: plan.recurrenceJson, procedure: occ.procedureVersionId,
    assignment: occ.assignmentMode, assignee: occ.assigneeUserId,
  }).from(occ)
    .innerJoin(plan, and(eq(plan.id, occ.planId), eq(plan.assetId, occ.assetId)))
    .innerJoin(asset, eq(asset.id, occ.assetId))
    .innerJoin(file, eq(file.planId, plan.id))
    .innerJoin(attachmentLink, and(eq(attachmentLink.attachmentId, file.attachmentId),
      eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.entityId, asset.id),
      eq(attachmentLink.role, "manual")))
    .where(and(
      inArray(occ.id, [...occurrenceIds]), inArray(occ.status, ["due", "pending"]),
      eq(occ.source, "plan"), eq(occ.priority, "normal"), eq(occ.title, plan.title),
      isNull(occ.blockedReason), isNull(occ.serviceBookingId), isNotNull(file.page),
      eq(asset.status, "installed"), isNull(asset.replacedByAssetId),
      eq(plan.status, "active"), eq(plan.priority, "normal"), eq(plan.requiresProfessional, false),
      inArray(plan.scheduleKind, ["interval_from_completion", "fixed_calendar", "seasonal_window"]),
    )).all();

  const units = new Set<string>();
  const ambiguous = new Set<string>();
  for (const row of rows) {
    const product = productKey(row.make, row.model);
    if (!product || !row.title.trim()) continue;
    const key = hash([product, row.file, row.page, row.title, row.due, row.kind, row.recurrence,
      row.procedure, row.assignment, row.assignee]);
    const unit = JSON.stringify([key, row.unit]);
    if (units.has(unit)) ambiguous.add(key);
    units.add(unit);
    result.set(row.id, key);
  }
  for (const [id, key] of result) if (ambiguous.has(key)) result.delete(id);
  return result;
}

export const MANUAL_TAG_PREFIX = "vh:manual:";

/** Stable across weekly reminders but never shared by two recipients. */
export function manualTagFor(recipient: string, key: string): string {
  return MANUAL_TAG_PREFIX + hash([recipient, key]);
}
