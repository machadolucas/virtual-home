import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { newId } from "@/db/ids";
import { maintenanceOccurrence, occurrenceProgressItem, type PROGRESS_STATES } from "@/db/schema/maintenance";
import { procedureChecklistItem, procedureStep } from "@/db/schema/procedures";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";

/**
 * Write one progress row.
 *
 * `stepId` / `checklistItemId` are checked against the occurrence's **frozen** procedure version,
 * so a step id from a newer draft cannot be recorded against work that was generated from an older
 * one.
 *
 * Reading-only changes can omit `state` to preserve the check's current status.
 * `valueText` / `valueNumber` / `attachmentId` distinguish **omitted** from **cleared**: an
 * omitted field leaves whatever is stored alone, `null` erases it. Without that distinction,
 * un-ticking and re-ticking a box — which says nothing about the reading — would silently destroy
 * a measurement somebody took, and a step update (which never carries values) would wipe them too.
 */
export function upsertProgress(
  tx: Db,
  occurrenceId: string,
  actorUserId: string | null,
  nowMs: number,
  values: {
    itemKind: "step" | "checklist";
    stepId: string | null;
    checklistItemId: string | null;
    state?: (typeof PROGRESS_STATES)[number];
    valueText?: string | null;
    valueNumber?: number | null;
    attachmentId?: string | null;
    expectedReading?: { kind: "text" | "number"; value: string | null };
  },
): string {
  const occ = tx
    .select({
      id: maintenanceOccurrence.id,
      status: maintenanceOccurrence.status,
      procedureVersionId: maintenanceOccurrence.procedureVersionId,
    })
    .from(maintenanceOccurrence)
    .where(eq(maintenanceOccurrence.id, occurrenceId))
    .get();
  if (!occ) throw new NotFoundError("maintenance_occurrence", occurrenceId);
  if (occ.status !== "pending" && occ.status !== "due") {
    throw new ConflictError("occurrence_not_open", `occurrence is ${occ.status}`, {
      status: occ.status,
    });
  }
  if (occ.procedureVersionId === null) {
    throw new ConflictError("no_procedure", "this task has no procedure to work through");
  }

  if (values.stepId !== null) {
    const step = tx
      .select({ id: procedureStep.id })
      .from(procedureStep)
      .where(
        and(
          eq(procedureStep.id, values.stepId),
          eq(procedureStep.versionId, occ.procedureVersionId),
        ),
      )
      .get();
    if (!step) throw new ValidationError("unknown_step", "that step is not in this task's procedure");
  }
  if (values.checklistItemId !== null) {
    const item = tx
      .select({ id: procedureChecklistItem.id, stepId: procedureChecklistItem.stepId, kind: procedureChecklistItem.requiresValue })
      .from(procedureChecklistItem)
      .where(
        and(
          eq(procedureChecklistItem.id, values.checklistItemId),
          eq(procedureChecklistItem.versionId, occ.procedureVersionId),
        ),
      )
      .get();
    if (!item || (values.expectedReading && (item.stepId !== values.stepId || item.kind !== values.expectedReading.kind))) {
      throw new ValidationError(
        "unknown_checklist_item",
        "that checklist item is not in this task's procedure",
      );
    }
  }

  // The unique index covers NULLable columns, where SQLite treats NULLs as distinct — so the
  // lookup is written out rather than left to `onConflictDoUpdate`.
  const existing = tx
    .select({
      id: occurrenceProgressItem.id,
      state: occurrenceProgressItem.state,
      valueText: occurrenceProgressItem.valueText,
      valueNumber: occurrenceProgressItem.valueNumber,
      attachmentId: occurrenceProgressItem.attachmentId,
    })
    .from(occurrenceProgressItem)
    .where(
      and(
        eq(occurrenceProgressItem.occurrenceId, occurrenceId),
        eq(occurrenceProgressItem.itemKind, values.itemKind),
        values.stepId === null
          ? isNull(occurrenceProgressItem.stepId)
          : eq(occurrenceProgressItem.stepId, values.stepId),
        values.checklistItemId === null
          ? isNull(occurrenceProgressItem.checklistItemId)
          : eq(occurrenceProgressItem.checklistItemId, values.checklistItemId),
      ),
    )
    .get();

  if (values.expectedReading) {
    const current = values.expectedReading.kind === "number" ? existing?.valueNumber : existing?.valueText;
    const intended = values.expectedReading.kind === "number" ? values.valueNumber : values.valueText;
    const latest = current == null ? null : String(current);
    if (existing && current === intended && values.state === undefined) return existing.id;
    if (latest !== values.expectedReading.value && (current ?? null) !== intended) {
      throw new ConflictError("checklist_reading_changed", "The saved reading changed.", {
        checklistItemId: values.checklistItemId, latest,
      });
    }
  }

  if (existing) {
    tx.update(occurrenceProgressItem)
      .set({
        state: values.state ?? existing.state,
        valueText: values.valueText === undefined ? existing.valueText : values.valueText,
        valueNumber: values.valueNumber === undefined ? existing.valueNumber : values.valueNumber,
        attachmentId:
          values.attachmentId === undefined ? existing.attachmentId : values.attachmentId,
        changedAtMs: nowMs,
        changedBy: actorUserId,
      })
      .where(eq(occurrenceProgressItem.id, existing.id))
      .run();
    return existing.id;
  }

  const rowId = newId();
  tx.insert(occurrenceProgressItem)
    .values({
      id: rowId,
      occurrenceId,
      itemKind: values.itemKind,
      stepId: values.stepId,
      checklistItemId: values.checklistItemId,
      state: values.state ?? "todo",
      valueText: values.valueText ?? null,
      valueNumber: values.valueNumber ?? null,
      attachmentId: values.attachmentId ?? null,
      changedAtMs: nowMs,
      changedBy: actorUserId,
    })
    .run();
  return rowId;
}
