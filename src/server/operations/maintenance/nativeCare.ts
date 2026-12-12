import "server-only";
import { z } from "zod";
import { writeTx, type Db } from "@/db/client";
import { headsetId } from "@/house/xr/headsetTasksTypes";
import type { ManifestIndex } from "@/house/model/manifestIndex";
import { badRequest, conflict, HttpError } from "@/server/api/handler";
import { equipmentCareForHeadset } from "@/server/queries/maintenance/headsetCare";
import type { Clock } from "@/domain/time";
import { upsertProgress } from "./progress";
import { domainCall } from "./shared";

export const careProgress = z.strictObject({
  progressRevision: z.string().regex(/^[0-9a-f]{64}$/),
  kind: z.enum(["step", "checklist"]),
  id: headsetId,
  state: z.enum(["done", "todo"]),
});

/** Only save a check the member explicitly made. Revalidate the exact marker,
 * frozen instructions and current evidence together before changing any progress. */
export function saveCareProgress(db: Db, index: ManifestIndex, fingerprint: string, accountId: string,
  placementId: string, query: { revision: string; task: string }, input: z.output<typeof careProgress>, clock: Clock) {
  return domainCall("care_progress", () => writeTx(db, tx => {
    const read = () => {
      const current = equipmentCareForHeadset(tx, index, fingerprint, accountId, placementId, query);
      if (!("task" in current)) throw badRequest("task_required");
      return current;
    };
    const current = read();
    const { task } = current;
    if (task.requiresProfessional) throw new HttpError(403, "professional_task");
    if (task.progressRevision !== input.progressRevision) throw conflict("care_progress_changed");
    const { procedure } = task;
    if (!procedure) throw badRequest("procedure_required");
    const step = procedure.steps.find(row => input.kind === "step"
      ? row.id === input.id : row.checklist.some(check => check.id === input.id));
    if (input.kind === "step") {
      if (!step) throw badRequest("unknown_headset_step");
    } else {
      const check = (step?.checklist ?? procedure.looseChecklist).find(item => item.id === input.id);
      if (!check) throw badRequest("unknown_headset_checklist");
      if (check.requiresValue !== null) throw badRequest("headset_checklist_value_required");
    }
    const before = task.progress.find(row => row.itemKind === input.kind &&
      (input.kind === "step" ? row.stepId : row.checklistItemId) === input.id);
    // A duplicate request cannot toggle a check, change attribution, or clear a reading.
    if ((before?.state ?? "todo") === input.state) return current;
    upsertProgress(tx, task.id, accountId, clock.now(), {
      itemKind: input.kind, stepId: step?.id ?? null,
      checklistItemId: input.kind === "checklist" ? input.id : null, state: input.state,
    });
    return read();
  }));
}
