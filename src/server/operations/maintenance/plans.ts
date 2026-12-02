import "server-only";
import { createHash } from "node:crypto";
import { isActiveMember } from "@/domain/memberAccess";
/**
 * Maintenance plans: create, edit, seed the schedule, cancel — plus the live schedule preview the
 * wizard shows.
 *
 * The structural rule these actions exist to protect is §2.4: **seeding writes
 * `schedule_anchor_date`, which is a scheduling input, and never a `completion` row, which is a
 * historical fact.** "Last done sometime in spring 2024" produces an immediately-overdue first
 * task and no history at all. `seedPlanSchedule` enforces that; nothing here works around it.
 */
import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import { writeTx, type Db } from "@/db/client";
import { newId } from "@/db/ids";
import { asset } from "@/db/schema/assets";
import { part } from "@/db/schema/inventory";
import { PRIORITIES, maintenancePlan, planFileCitation, planMaterial, serviceProvider } from "@/db/schema/maintenance";
import { idempotencyKey as receiptTable, PLAN_FROM_FILE_RECEIPT_PREFIX } from "@/db/schema/system";
import { procedure } from "@/db/schema/procedures";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import {
  cancelPlan,
  createOccurrenceForPlan,
  loadPlan,
  openOccurrenceOfPlan,
  seedPlanSchedule,
  writeAuditLog,
  SEED_KINDS,
} from "@/domain/occurrence";
import { recurrenceRuleSchema } from "@/domain/recurrence";
import {
  SCHEDULE_FORM_KINDS,
  previewDueDates,
  scheduleKindOf,
} from "@/features/maintenance/schedule";
import { defineOperation as action, revalidatePath } from "@/server/operations/core";
import { HttpError } from "@/server/api/handler";
import { resolveScheduleFile } from "@/server/queries/maintenance/planFile";
import { maintenanceContext } from "@/server/queries/maintenance/context";
import { readProcedureStart } from "@/server/queries/maintenance/procedureStart";
import { listPlanTargets, parseTargetValue, resolveTargets, targetKey, targetOf, type TargetRef } from "@/server/queries/maintenance/targets";
import {
  domainCall,
  id,
  invalid,
  idempotencyKey,
  localDate,
  optionalNote,
  optionalReason,
  positiveQtyMilli,
  revalidateMaintenance,
} from "@/server/operations/maintenance/shared";

const materialInput = z.object({
  partId: id,
  qtyMilli: positiveQtyMilli,
  isRequired: z.boolean(),
  notes: z.string().trim().max(500).nullish(),
});

export const planFields = z.object({
  /** `asset:<id>` | `system:<id>` | `location:<id>` — a plan targets exactly one. */
  target: z.string().min(3).max(80),
  title: z.string().trim().min(1).max(200),
  description: optionalNote.nullish(),
  procedureId: id.nullish(),
  /** Which question the form asked; decides `maintenance_plan.schedule_kind`. */
  scheduleFormKind: z.enum(SCHEDULE_FORM_KINDS),
  rule: recurrenceRuleSchema,
  assignmentMode: z.enum(["user", "shared"]),
  assigneeUserId: id.nullish(),
  priority: z.enum(PRIORITIES),
  estimatedMinutes: z.number().int().min(1).max(100_000).nullish(),
  requiresProfessional: z.boolean(),
  defaultProviderId: id.nullish(),
  materials: z.array(materialInput).max(50),
  status: z.enum(["active", "paused"]),
});

function parseTarget(target: string): NonNullable<ReturnType<typeof parseTargetValue>> {
  const ref = parseTargetValue(target);
  if (ref === null) throw new ValidationError("invalid_target", `not a target: ${target}`);
  return ref;
}

function assertProcedure(tx: Db, procedureId: string | null | undefined): string | null {
  if (procedureId === null || procedureId === undefined) return null;
  const row = tx.select({ id: procedure.id }).from(procedure).where(eq(procedure.id, procedureId)).get();
  if (!row) throw new NotFoundError("procedure", procedureId);
  return row.id;
}

function writeMaterials(
  tx: Db,
  planId: string,
  materials: readonly z.infer<typeof materialInput>[],
): void {
  const partIds = [...new Set(materials.map((line) => line.partId))];
  if (partIds.length > 0) {
    const known = tx
      .select({ id: part.id })
      .from(part)
      .where(inArray(part.id, partIds))
      .all()
      .map((row) => row.id);
    const missing = partIds.filter((partId) => !known.includes(partId));
    if (missing.length > 0) throw new NotFoundError("part", missing[0]);
  }
  tx.delete(planMaterial).where(eq(planMaterial.planId, planId)).run();
  const seen = new Set<string>();
  for (const line of materials) {
    // `ux_plan_material` is one row per (plan, part): the last entry for a part wins rather than
    // the whole save failing on a duplicate the user did not notice.
    if (seen.has(line.partId)) continue;
    seen.add(line.partId);
    tx.insert(planMaterial)
      .values({
        id: newId(),
        planId,
        partId: line.partId,
        qtyMilli: line.qtyMilli,
        isRequired: line.isRequired,
        notes: line.notes ?? null,
      })
      .run();
  }
}

const seedInput = z.object({
  kind: z.enum(SEED_KINDS),
  date: localDate.optional(),
  note: z.string().trim().max(500).optional(),
});

function assertActiveProvider(tx:Db,providerId:string|null|undefined):void {
  if(providerId==null)return;
  const provider=tx.select().from(serviceProvider).where(eq(serviceProvider.id,providerId)).get();
  if(!provider)throw new NotFoundError("service_provider",providerId);
  if(provider.archivedAtMs!==null)throw new ValidationError("provider_archived","Choose an active provider.");
}

const planSourceFile = z.strictObject({
  id,
  page: z.number().int().min(1).max(10_000).nullable(),
  expectedAccountId: id,
  requestId: idempotencyKey,
});

type CreatedPlan = { planId: string; firstOccurrenceId: string | null; firstDueDate: string | null };

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Create a plan and seed its schedule in one transaction, so a plan never exists in a state where
 * nobody has been asked "when was this last done?".
 */
export const createPlan = action(
  z.object({
    plan: planFields,
    seed: seedInput,
    expectedEquipmentStatus: z.literal("installed").optional(),
    expectedProcedureVersionId: id.optional(),
    sourceFile: planSourceFile.optional(),
    idempotencyKey: idempotencyKey.optional(),
  }).refine(input => !(input.sourceFile && input.idempotencyKey), {
    message: "A schedule from a file uses its own confirmation key.",
  }),
  (input, session) => {
    const { plan, seed, sourceFile } = input;
    const userId = session.user.id;
    if (sourceFile && sourceFile.expectedAccountId !== userId) throw new HttpError(403, "plan_file_account_changed");
    const { handle, ctx } = maintenanceContext(userId);
    // Include all parsed plan fields, material lines, starting date and contextual guards.
    const receipt = sourceFile ? {
      key: PLAN_FROM_FILE_RECEIPT_PREFIX + digest([userId, sourceFile.requestId]),
      payloadHash: digest([sourceFile.id, sourceFile.page, plan, seed, input.expectedEquipmentStatus, input.expectedProcedureVersionId]),
    } : null;

    const result = domainCall("create_plan", () =>
      writeTx(handle.db, (tx) => {
        if (receipt) {
          const saved = tx.select({ response: receiptTable.responseJson }).from(receiptTable)
            .where(and(eq(receiptTable.key, receipt.key), eq(receiptTable.userId, userId))).get();
          if (saved) {
            const previous = JSON.parse(saved.response) as { payloadHash: string; result: CreatedPlan };
            if (previous.payloadHash !== receipt.payloadHash) {
              throw new ConflictError("plan_file_request_conflict", "This schedule was already saved with different details.", { planId: previous.result.planId });
            }
            return previous.result;
          }
        }
        if (plan.assignmentMode === "user" && (plan.assigneeUserId ?? null) === null) {
          throw new ValidationError("assignee_required", "pick who this plan is assigned to");
        }
        const ref = parseTarget(plan.target);
        if (sourceFile) {
          if (plan.scheduleFormKind === "one_off" || plan.scheduleFormKind !== plan.rule.kind) {
            throw new ValidationError("plan_file_requires_recurrence", "Choose a recurring schedule for this file.");
          }
          const source = resolveScheduleFile(tx, sourceFile.id, sourceFile.page);
          if ("error" in source) throw new ValidationError(source.error, "Reopen the file to review the source.");
          if (!listPlanTargets(tx, ref).length) {
            throw new ValidationError(ref.assetId ? "equipment_unavailable" : "plan_target_unavailable", "Choose another target for this work.");
          }
        } else if (input.expectedEquipmentStatus && ref.assetId !== null) {
          const unit = tx.select({ status: asset.status }).from(asset).where(eq(asset.id, ref.assetId)).get();
          if (unit?.status !== input.expectedEquipmentStatus) throw new ValidationError("equipment_unavailable", "Choose another target for this work.");
        }
        if (plan.assignmentMode === "user" && (!plan.assigneeUserId || !isActiveMember(tx, plan.assigneeUserId))) throw new ValidationError("inactive_assignee", "Choose an active member.");
        assertActiveProvider(tx,plan.defaultProviderId);
        if (input.expectedProcedureVersionId) {
          const source = readProcedureStart(tx, input.expectedProcedureVersionId, "save");
          if (!source || source.procedureId !== plan.procedureId || source.current?.id !== input.expectedProcedureVersionId) {
            throw new ConflictError("task_instructions_changed", "Review the instructions for this task.", {
              expected: input.expectedProcedureVersionId,
              current: source?.procedureId === plan.procedureId ? source?.current ?? null : null,
            });
          }
        }
        const procedureId = assertProcedure(tx, plan.procedureId);
        const planId = newId();
        const now = ctx.clock.now();

        tx.insert(maintenancePlan)
          .values({
            id: planId,
            title: plan.title,
            description: plan.description ?? null,
            assetId: ref.assetId,
            systemId: ref.systemId,
            locationId: ref.locationId,
            procedureId,
            scheduleKind: scheduleKindOf(plan.scheduleFormKind),
            recurrenceJson: JSON.stringify(plan.rule),
            scheduleAnchorDate: null,
            scheduleAnchorSource: "none",
            assignmentMode: plan.assignmentMode,
            assigneeUserId: plan.assignmentMode === "user" ? (plan.assigneeUserId ?? null) : null,
            priority: plan.priority,
            estimatedMinutes: plan.estimatedMinutes ?? null,
            requiresProfessional: plan.requiresProfessional,
            defaultProviderId: plan.defaultProviderId ?? null,
            status: plan.status,
            createdAtMs: now,
            updatedAtMs: now,
            createdBy: ctx.actorUserId,
            updatedBy: ctx.actorUserId,
          })
          .run();

        writeMaterials(tx, planId, plan.materials);
        writeAuditLog(tx, ctx, {
          entityTable: "maintenance_plan",
          entityId: planId,
          action: "created",
          summary: `Created plan "${plan.title}"`,
        });

        const first = seedPlanSchedule(tx, ctx, planId, seed);
        const created: CreatedPlan = { planId, firstOccurrenceId: first?.id ?? null, firstDueDate: first?.dueDate ?? null };
        if (sourceFile && receipt) {
          tx.insert(planFileCitation).values({ planId, attachmentId: sourceFile.id, page: sourceFile.page }).run();
          tx.insert(receiptTable).values({
            key: receipt.key, userId, createdAtMs: now,
            responseJson: JSON.stringify({ payloadHash: receipt.payloadHash, result: created }),
          }).run();
        }
        return created;
      }),
    );
    const { assetId } = parseTarget(plan.target);
    if (assetId !== null) revalidatePath(`/equipment/${assetId}`);
    if (plan.procedureId) revalidatePath(`/procedures/${plan.procedureId}`);
    if (sourceFile) revalidatePath(`/documents/${sourceFile.id}`);
    revalidateMaintenance(undefined, result.planId);
    return result;
  },
);

function editPlanTarget(tx: Db, existing: TargetRef, requested: string, expected: string | undefined, reviewed: boolean): TargetRef {
  const current = targetKey(existing);
  const conflicting = expected !== undefined && expected !== current;
  if (!reviewed && requested === expected) return existing;
  if (requested === current && !(reviewed && conflicting)) return existing;
  const proposed = parseTarget(requested);
  const eligible = listPlanTargets(tx, proposed).length > 0;
  if (conflicting || !eligible) {
    const saved = targetOf(resolveTargets(tx, [existing]), existing);
    const details = {
      currentTarget: current, currentLabel: saved?.name, currentHint: saved?.context,
      unavailableTarget: eligible ? null : requested,
    };
    if (conflicting) throw new ConflictError("plan_target_changed", "The plan is now attached to a different target.", details);
    throw new ValidationError("plan_target_unavailable", "Choose equipment, a system or a place that is available for this plan.", details);
  }
  return proposed;
}

/**
 * Edit a plan. Open work is **not** rewritten: an occurrence snapshots the plan at generation
 * time, so somebody standing in front of the equipment keeps the task they started.
 *
 * Changing the rule therefore takes effect on the next occurrence, which the UI says out loud.
 */
export const updatePlan = action(
  z.object({
    planId: id,
    plan: planFields,
    expectedTarget: planFields.shape.target.optional(),
    targetReviewed: z.boolean().default(false),
    idempotencyKey: idempotencyKey.optional(),
  }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    const { plan } = input;
    if (plan.assignmentMode === "user" && (plan.assigneeUserId ?? null) === null) {
      throw invalid("assignee_required", "pick who this plan is assigned to");
    }

    domainCall("update_plan", () =>
      writeTx(handle.db, (tx) => {
        const existing = loadPlan(tx, input.planId);
        if (existing.status === "cancelled") {
          throw new ConflictError("plan_cancelled", "a cancelled plan cannot be edited");
        }
        const ref = editPlanTarget(tx, existing, plan.target, input.expectedTarget, input.targetReviewed);
        if (plan.assignmentMode === "user" && (!plan.assigneeUserId || !isActiveMember(tx, plan.assigneeUserId))) throw new ValidationError("inactive_assignee", "Choose an active member.");
        assertActiveProvider(tx,plan.defaultProviderId);
        const procedureId = assertProcedure(tx, plan.procedureId);
        const now = ctx.clock.now();

        tx.update(maintenancePlan)
          .set({
            title: plan.title,
            description: plan.description ?? null,
            assetId: ref.assetId,
            systemId: ref.systemId,
            locationId: ref.locationId,
            procedureId,
            scheduleKind: scheduleKindOf(plan.scheduleFormKind),
            recurrenceJson: JSON.stringify(plan.rule),
            assignmentMode: plan.assignmentMode,
            assigneeUserId: plan.assignmentMode === "user" ? (plan.assigneeUserId ?? null) : null,
            priority: plan.priority,
            estimatedMinutes: plan.estimatedMinutes ?? null,
            requiresProfessional: plan.requiresProfessional,
            defaultProviderId: plan.defaultProviderId ?? null,
            status: plan.status,
            updatedAtMs: now,
            updatedBy: ctx.actorUserId,
          })
          .where(eq(maintenancePlan.id, input.planId))
          .run();

        writeMaterials(tx, input.planId, plan.materials);
        writeAuditLog(tx, ctx, {
          entityTable: "maintenance_plan",
          entityId: input.planId,
          action: "updated",
          summary: `Edited plan "${plan.title}"`,
          changes: {
            title: [existing.title, plan.title],
            recurrenceJson: [existing.recurrenceJson, JSON.stringify(plan.rule)],
            status: [existing.status, plan.status],
            target: [targetKey(existing), targetKey(ref)],
          },
        });

        // Pausing a plan should stop nagging about work nobody intends to schedule; the open
        // occurrence is left alone, because pausing is not cancelling.
        if (plan.status === "active" && openOccurrenceOfPlan(tx, input.planId) === null) {
          createOccurrenceForPlan(tx, ctx, input.planId);
        }
        if (existing.assetId !== ref.assetId) {
          if (existing.assetId) revalidatePath(`/equipment/${existing.assetId}`);
          if (ref.assetId) revalidatePath(`/equipment/${ref.assetId}`);
        }
        if (existing.procedureId && procedureId !== existing.procedureId) revalidatePath(`/procedures/${existing.procedureId}`);
        refreshPlanSources(tx, input.planId);
      }),
    );
    revalidateMaintenance(undefined, input.planId);
    return { planId: input.planId };
  },
);

/**
 * Answer "when was this last done?" for a plan that was saved with "ask me later", or re-anchor an
 * existing one. Writes an anchor, never a completion.
 */
export const seedPlan = action(
  z.object({ planId: id, seed: seedInput, idempotencyKey: idempotencyKey.optional() }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    const result = domainCall("seed_plan", () =>
      writeTx(handle.db, (tx) => {
        const occ = seedPlanSchedule(tx, ctx, input.planId, input.seed);
        refreshPlanSources(tx, input.planId);
        return { occurrenceId: occ?.id ?? null, dueDate: occ?.dueDate ?? null };
      }),
    );
    revalidateMaintenance(result.occurrenceId ?? undefined, input.planId);
    return result;
  },
);

/** Cancel a plan: its open occurrence closes, both recipients are cleared, nothing regenerates. */
export const cancelPlanAction = action(
  z.object({ planId: id, reason: optionalReason, idempotencyKey: idempotencyKey.optional() }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    domainCall("cancel_plan", () =>
      writeTx(handle.db, (tx) => {
        cancelPlan(tx, ctx, input.planId, input.reason);
        refreshPlanSources(tx, input.planId);
      }),
    );
    revalidateMaintenance(undefined, input.planId);
    return { planId: input.planId };
  },
);

/**
 * Generate the plan's next occurrence now, for a plan that has an anchor but (because it was
 * paused, or because its last occurrence was closed while paused) no open work.
 */
export const generateNextOccurrence = action(
  z.object({ planId: id, idempotencyKey: idempotencyKey.optional() }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    const result = domainCall("generate", () =>
      writeTx(handle.db, (tx) => {
        const occ = createOccurrenceForPlan(tx, ctx, input.planId);
        if (occ) refreshPlanSources(tx, input.planId);
        return { occurrenceId: occ?.id ?? null, dueDate: occ?.dueDate ?? null };
      }),
    );
    revalidateMaintenance(result.occurrenceId ?? undefined, input.planId);
    return result;
  },
);

function refreshPlanSources(db: Db, planId: string) {
  const plan = db.select({ procedureId: maintenancePlan.procedureId, fileId: planFileCitation.attachmentId }).from(maintenancePlan)
    .leftJoin(planFileCitation, eq(planFileCitation.planId, maintenancePlan.id))
    .where(eq(maintenancePlan.id, planId)).get();
  if (plan?.procedureId) revalidatePath(`/procedures/${plan.procedureId}`);
  if (plan?.fileId) revalidatePath(`/documents/${plan.fileId}`);
}

/**
 * The wizard's live preview: the next three due dates for a rule that has not been saved.
 *
 * Runs on the server so it uses the household time zone and the same `computeNextDue` the
 * scheduler uses — a preview computed in the browser's zone would be a different answer.
 */
export const previewSchedule = action(
  z.object({
    rule: recurrenceRuleSchema,
    anchorDate: localDate.nullish(),
    count: z.number().int().min(1).max(6).optional(),
  }),
  (input, session) => {
    const { settings, nowMs, today } = maintenanceContext(session.user.id);
    const preview = previewDueDates({
      rule: input.rule,
      anchorDate: input.anchorDate ?? null,
      nowMs,
      tz: settings.timezone,
      count: input.count ?? 3,
    });
    return { ...preview, today, tz: settings.timezone };
  },
);
