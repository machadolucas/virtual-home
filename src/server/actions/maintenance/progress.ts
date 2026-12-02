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
import { writeTx } from "@/db/client";
import { PROGRESS_STATES } from "@/db/schema/maintenance";
import { savedProgress, upsertProgress } from "@/server/operations/maintenance/progress";
import { HttpError } from "@/server/api/handler";
import { action } from "@/server/api/action";
import { maintenanceContext } from "@/server/queries/maintenance/context";
import { domainCall, id } from "./shared";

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
    expectedPhotoRevision: z.number().int().nullable().optional(),
    expectedAccountId: id.optional(),
  }).refine((value) =>
    value.state !== undefined || value.valueText !== undefined ||
    value.valueNumber !== undefined || value.attachmentId !== undefined,
    { message: "Choose a checklist state or supply a reading." },
  ),
  (input, session) => {
    if (input.expectedAccountId !== undefined && input.expectedAccountId !== session.user.id) throw new HttpError(403, "photo_account_changed");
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
          expectedPhotoRevision: input.expectedPhotoRevision,
        });
        return savedProgress(tx, rowId);
      }),
    );
  },
);
