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
import { checklistReading, readingValues, savedProgress, upsertProgress } from "@/server/operations/maintenance/progress";
import { HttpError } from "@/server/api/handler";
import { action } from "@/server/api/action";
import { maintenanceContext } from "@/server/queries/maintenance/context";
import { domainCall, id } from "./shared";

export const setStepProgress = action(
  z.object({
    occurrenceId: id,
    stepId: id,
    state: z.enum(PROGRESS_STATES),
    expectedAccountId: id.optional(),
    readings: z.array(checklistReading).max(40).optional(),
  }).refine(({ stepId, readings = [] }) =>
    readings.every(item => item.stepId === stepId) &&
    new Set(readings.map(item => item.checklistItemId)).size === readings.length,
    { message: "Include each reading from this step once." }),
  (input, session) => {
    if ((input.readings?.length || input.expectedAccountId !== undefined) && input.expectedAccountId !== session.user.id) {
      throw new HttpError(403, "progress_account_changed");
    }
    const { handle, nowMs } = maintenanceContext(session.user.id);
    return domainCall("step_progress", () =>
      writeTx(handle.db, (tx) => {
        const readings = (input.readings ?? []).map(item => savedProgress(tx,
          upsertProgress(tx, input.occurrenceId, session.user.id, nowMs, readingValues(item)),
        ));
        const rowId = upsertProgress(tx, input.occurrenceId, session.user.id, nowMs, {
          itemKind: "step",
          stepId: input.stepId,
          checklistItemId: null,
          state: input.state,
        });
        return { ...savedProgress(tx, rowId), readings };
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
    reading: checklistReading.optional(),
    valueText: z.string().trim().max(500).nullish(),
    valueNumber: z.number().finite().nullish(),
    attachmentId: id.nullish(),
    expectedPhotoRevision: z.number().int().nullable().optional(),
    expectedAccountId: id.optional(),
  }).refine((value) => value.reading
    ? value.reading.checklistItemId === value.checklistItemId && value.reading.stepId === (value.stepId ?? null)
      && value.valueText === undefined && value.valueNumber === undefined &&
      value.attachmentId === undefined && value.expectedPhotoRevision === undefined
    : value.state !== undefined || value.valueText !== undefined ||
      value.valueNumber !== undefined || value.attachmentId !== undefined,
    { message: "Choose a checklist state or supply a reading." },
  ),
  (input, session) => {
    if ((input.reading || input.expectedAccountId !== undefined) && input.expectedAccountId !== session.user.id) {
      throw new HttpError(403, input.reading ? "progress_account_changed" : "photo_account_changed");
    }
    const { handle, nowMs } = maintenanceContext(session.user.id);
    return domainCall("checklist_progress", () =>
      writeTx(handle.db, (tx) => {
        const rowId = upsertProgress(tx, input.occurrenceId, session.user.id, nowMs, input.reading ? {
          ...readingValues(input.reading), state: input.state,
        } : {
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
