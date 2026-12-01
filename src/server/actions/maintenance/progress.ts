"use server";
/**
 * Guided-procedure progress: ticking a step or a checklist item while standing in front of the
 * equipment.
 *
 * Rows are created lazily on first interaction and are **retained after completion** as part of
 * the record (`occurrence_progress_item`), which is what makes "resume at the first unfinished
 * step" survive a phone locking itself, a navigation, or a server restart.
 */
import { z } from "zod";
import { eq } from "drizzle-orm";
import { writeTx } from "@/db/client";
import { occurrenceProgressItem, PROGRESS_STATES } from "@/db/schema/maintenance";
import { upsertProgress } from "@/server/operations/maintenance/progress";
import { action } from "@/server/api/action";
import { maintenanceContext } from "@/server/queries/maintenance/context";
import { domainCall, id } from "./shared";

// Only the procedure runner reads these rows. Return the committed state so it can update the
// active task in place without reloading its intercepted route and losing the open form or focus.
function savedProgress(tx: Parameters<typeof upsertProgress>[0], id: string) {
  return tx.select({
    id: occurrenceProgressItem.id,
    itemKind: occurrenceProgressItem.itemKind,
    stepId: occurrenceProgressItem.stepId,
    checklistItemId: occurrenceProgressItem.checklistItemId,
    state: occurrenceProgressItem.state,
    valueText: occurrenceProgressItem.valueText,
    valueNumber: occurrenceProgressItem.valueNumber,
    changedAtMs: occurrenceProgressItem.changedAtMs,
  }).from(occurrenceProgressItem).where(eq(occurrenceProgressItem.id, id)).get()!;
}

export const setStepProgress = action(
  z.object({
    occurrenceId: id,
    stepId: id,
    state: z.enum(PROGRESS_STATES),
  }),
  (input, session) => {
    const { handle, nowMs } = maintenanceContext(session.user.id);
    return domainCall("step_progress", () =>
      writeTx(handle.db, (tx) => {
        const rowId = upsertProgress(tx, input.occurrenceId, session.user.id, nowMs, {
          itemKind: "step",
          stepId: input.stepId,
          checklistItemId: null,
          state: input.state,
        });
        return savedProgress(tx, rowId);
      }),
    );
  },
);

/**
 * Tick a checklist item, optionally recording the value it requires (a number with a unit, a short
 * text, or a photo attachment).
 */
export const setChecklistProgress = action(
  z.object({
    occurrenceId: id,
    checklistItemId: id,
    stepId: id.nullish(),
    state: z.enum(PROGRESS_STATES).optional(),
    valueText: z.string().trim().max(500).nullish(),
    valueNumber: z.number().finite().nullish(),
    attachmentId: id.nullish(),
  }).refine((value) =>
    value.state !== undefined || value.valueText !== undefined ||
    value.valueNumber !== undefined || value.attachmentId !== undefined,
    { message: "Choose a checklist state or supply a reading." },
  ),
  (input, session) => {
    const { handle, nowMs } = maintenanceContext(session.user.id);
    return domainCall("checklist_progress", () =>
      writeTx(handle.db, (tx) => {
        const rowId = upsertProgress(tx, input.occurrenceId, session.user.id, nowMs, {
          itemKind: "checklist",
          stepId: input.stepId ?? null,
          checklistItemId: input.checklistItemId,
          state: input.state,
          // Passed straight through, `undefined` included: the schema is `nullish()`, so a field
          // the form did not send stays as it is and an explicit `null` clears it.
          valueText: input.valueText,
          valueNumber: input.valueNumber,
          attachmentId: input.attachmentId,
        });
        return savedProgress(tx, rowId);
      }),
    );
  },
);
