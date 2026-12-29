import "server-only";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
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
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { writeTx, type Db } from "@/db/client";
import { newId } from "@/db/ids";
import { asset, system } from "@/db/schema/assets";
import { location } from "@/db/schema/model";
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
  type DomainCtx,
  type PlanRow,
} from "@/domain/occurrence";
import { NEW_PROPERTY_TARGET, PROPERTY_SLUG, WHOLE_PROPERTY_LABEL, wholeProperty } from "@/domain/wholeProperty";
import { parseRecurrenceRule, recurrenceRuleSchema } from "@/domain/recurrence";
import {
  SCHEDULE_FORM_KINDS,
  previewDueDates,
  scheduleKindOf,
} from "@/features/maintenance/schedule";
import { defineOperation as action, revalidatePath } from "@/server/operations/core";
import { HttpError } from "@/server/api/handler";
import { linkedFileEquipmentIds, readPageInstructions, resolveScheduleFile } from "@/server/queries/maintenance/planFile";
import { linkDocument } from "@/server/documents/service";
import { equipmentCare, reviewedManualOptions, matchingScheduleUnits, MAX_MANUAL_PLANS } from "@/server/documents/equipmentCare";
import { maintenanceContext } from "@/server/queries/maintenance/context";
import { plansWaitingForStart } from "@/server/queries/maintenance/planSetup";
import { readProcedureStart } from "@/server/queries/maintenance/procedureStart";
import { matchingOpenTask, matchingWaitingPlan, readRepeatWork, repeatTarget } from "@/server/queries/maintenance/repeatWork";
import { listPlanTargets, parseTargetValue, resolveTargets, targetKey, targetOf, type TargetRef } from "@/server/queries/maintenance/targets";
import {
  domainCall,
  id,
  idempotencyKey,
  localDate,
  optionalNote,
  optionalReason,
  positiveQtyMilli,
  revalidateMaintenance,
} from "@/server/operations/maintenance/shared";
import { expectedMaterialUnits, prepareMaterials, sameMaterials } from "./authoringMaterials";

const materialInput = z.object({
  partId: id,
  qtyMilli: positiveQtyMilli,
  isRequired: z.boolean(),
  notes: z.string().trim().max(500).nullish(),
});

export const planFields = z.object({
  /** A saved target key, or the explicit whole-property choice before its first save. */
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

/** Called only in the same write transaction as the plan, after any idempotency replay. */
function resolvePlanTarget(tx: Db, ctx: DomainCtx, target: string): TargetRef {
  if (target !== NEW_PROPERTY_TARGET) {
    const ref = parseTargetValue(target);
    if (!ref) throw new ValidationError("invalid_target", `not a target: ${target}`);
    return ref;
  }
  const roots = tx.select({ id: location.id, slug: location.slug, kind: location.kind }).from(location)
    .where(or(eq(location.kind, "property"), eq(location.slug, PROPERTY_SLUG))).all();
  const property = wholeProperty(roots);
  if (property === "ambiguous") throw new ConflictError("whole_property_unavailable", "Choose a specific place for this work.");
  if (property !== "missing") return { assetId: null, systemId: null, locationId: property.id };
  const id = newId();
  const now = ctx.clock.now();
  tx.insert(location).values({ id, kind: "property", name: WHOLE_PROPERTY_LABEL, slug: PROPERTY_SLUG,
    createdAtMs: now, updatedAtMs: now, createdBy: ctx.actorUserId, updatedBy: ctx.actorUserId }).run();
  return { assetId: null, systemId: null, locationId: id };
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
  expectedUnits: z.infer<typeof expectedMaterialUnits>,
  edit?: { expectedMaterials?: readonly z.infer<typeof materialInput>[] },
): void {
  const saved = edit ? tx.select().from(planMaterial).where(eq(planMaterial.planId, planId)).all() : [];
  if (edit?.expectedMaterials && !sameMaterials(saved, edit.expectedMaterials)) {
    throw new ConflictError("plan_materials_changed", "The saved supply list changed. Review it before editing again.");
  }
  const next = prepareMaterials(tx, materials, saved, expectedUnits);
  if (sameMaterials(saved, next)) return;
  const ids = new Map(saved.map(line => [line.partId, line.id]));
  if (saved.length) tx.delete(planMaterial).where(eq(planMaterial.planId, planId)).run();
  if (next.length) tx.insert(planMaterial).values(next.map(line => ({
    id: ids.get(line.partId) ?? newId(), planId, ...line,
  }))).run();
  revalidatePlanSupplies([...ids.keys(), ...next.map(line => line.partId)]);
}

function revalidatePlanSupplies(partIds: string[]) {
  revalidatePath("/supplies");
  revalidatePath("/supplies/shopping");
  for (const id of new Set(partIds)) revalidatePath(`/supplies/${id}`);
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
  fromEquipmentId: id.optional(),
  reviewedDuplicate: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

type CreatedPlan = { planId: string; firstOccurrenceId: string | null; firstDueDate: string | null };
type PlanReceipt = { payloadHash: string; result: CreatedPlan; oneOff?: boolean };

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** A second draft has a new request ID, even when two people follow the very same
 * manual reminder. Check the cited page, physical target and rule inside the write lock. */
function checkFileSchedule(tx: Db, source: z.infer<typeof planSourceFile>, ref: TargetRef, plan: z.infer<typeof planFields>) {
  const titleKey = (title: string) => title.trim().normalize("NFC").toLowerCase().replace(/\s+/gu, " ");
  const matches = tx.select({
    id: maintenancePlan.id, title: maintenancePlan.title, status: maintenancePlan.status,
    updatedAtMs: maintenancePlan.updatedAtMs, recurrence: maintenancePlan.recurrenceJson,
  }).from(planFileCitation).innerJoin(maintenancePlan, eq(maintenancePlan.id, planFileCitation.planId))
    .where(and(eq(planFileCitation.attachmentId, source.id),
      source.page === null ? isNull(planFileCitation.page) : eq(planFileCitation.page, source.page),
      ref.assetId ? eq(maintenancePlan.assetId, ref.assetId) : ref.systemId ? eq(maintenancePlan.systemId, ref.systemId)
        : eq(maintenancePlan.locationId, ref.locationId!),
      inArray(maintenancePlan.status, ["active", "paused"]),
      eq(maintenancePlan.scheduleKind, scheduleKindOf(plan.scheduleFormKind))))
    .orderBy(asc(maintenancePlan.status), asc(maintenancePlan.id)).all()
    .filter(row => titleKey(row.title) === titleKey(plan.title) &&
      isDeepStrictEqual(parseRecurrenceRule(row.recurrence), plan.rule));
  const first = matches[0];
  if (!first) return;
  const review = digest([source.expectedAccountId, source.id, source.page, targetKey(ref), matches]);
  if (source.reviewedDuplicate !== review) {
    throw new ConflictError("plan_file_duplicate", "A matching schedule already exists.", {
      planId: first.id, paused: first.status === "paused", review,
    });
  }
}

function insertScheduledPlan(
  tx: Db, ctx: DomainCtx, plan: z.infer<typeof planFields>, ref: TargetRef, procedureId: string | null,
  seed: z.infer<typeof seedInput>, units?: z.infer<typeof expectedMaterialUnits>,
): CreatedPlan {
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
  writeMaterials(tx, planId, plan.materials, units);
  writeAuditLog(tx, ctx, {
    entityTable: "maintenance_plan",
    entityId: planId,
    action: "created",
    summary: `Created plan "${plan.title}"`,
  });
  const first = seedPlanSchedule(tx, ctx, planId, seed);
  const created: CreatedPlan = { planId, firstOccurrenceId: first?.id ?? null, firstDueDate: first?.dueDate ?? null };
  return created;
}

interface ManualScheduleReceipt {
  payloadHash: string;
  plans: (CreatedPlan & { title: string; fileId: string; assetId?: string; procedureId?: string })[];
}

export const startManualSchedules = action(
  z.strictObject({
    expectedAccountId: id,
    unitId: id,
    requestId: idempotencyKey,
    shared: z.boolean(),
    choices: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(16),
    alsoApply: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(MAX_MANUAL_PLANS).optional(),
    otherUnitsOnly: z.literal(true).optional(),
    instructions: z.array(z.strictObject({ choice: z.string().regex(/^[a-f0-9]{64}$/), version: id })).min(1).max(16).optional(),
  }).refine(input => {
    const count = (input.otherUnitsOnly ? 0 : 1) + (input.alsoApply?.length ?? 0);
    return count > 0 && input.choices.length * count <= MAX_MANUAL_PLANS;
  }),
  (input, session) => {
    const userId = session.user.id;
    if (input.expectedAccountId !== userId) throw new HttpError(403, "plan_file_account_changed");
    const { handle, ctx, today, nowMs, tz } = maintenanceContext(userId);
    const key = PLAN_FROM_FILE_RECEIPT_PREFIX + "group:" + digest([userId, input.requestId]);
    const payloadHash = digest(input);
    const result = domainCall("start_manual_schedules", () => writeTx(handle.db, tx => {
      const saved = tx.select({ response: receiptTable.responseJson }).from(receiptTable)
        .where(and(eq(receiptTable.key, key), eq(receiptTable.userId, userId))).get();
      if (saved) {
        const previous = JSON.parse(saved.response) as ManualScheduleReceipt;
        if (previous.payloadHash !== payloadHash) throw new ConflictError("plan_file_request_conflict", "Check previously saved schedules.");
        return previous.plans;
      }
      const { unitId, shared } = input;
      if (!isActiveMember(tx, userId)) throw new ValidationError("inactive_assignee", "Sign in again.");
      const { items, partial } = equipmentCare(tx, unitId);
      const offers = reviewedManualOptions(tx, items, unitId, today, nowMs, tz, input.otherUnitsOnly);
      const steps = new Map(input.instructions?.map(row => [row.choice, row.version]));
      if (steps.size !== (input.instructions?.length ?? 0) || [...steps.keys()].some(key => !input.choices.includes(key))) {
        throw new ConflictError("manual_schedules_changed", "Check the selected instructions.");
      }
      const selected = offers.flatMap(offer => {
        const choice = offer.choices.find(option => input.choices.includes(option.key));
        if (!choice) return [];
        const version = steps.get(choice.key);
        const guide = offer.guides.find(row => row.id === version);
        if ((version && !guide) || (offer.previousProcedure && guide?.procedureId !== offer.previousProcedure)) {
          throw new ConflictError("manual_schedules_changed", "Check the published instructions for this page.");
        }
        return [{ offer, choice, procedureId: guide?.procedureId }];
      });
      // One choice per task. Never partially apply a stale batch.
      if (selected.length !== input.choices.length) throw new ConflictError("manual_schedules_changed", "Check the latest suggestions.");
      const requested = input.alsoApply ?? [];
      const others = requested.length && !partial
        ? matchingScheduleUnits(tx, unitId, offers).filter(unit => requested.includes(unit.review)
            && input.choices.every(key => unit.keys.includes(key)))
        : [];
      if (others.length !== requested.length) {
        throw new ConflictError("manual_schedules_changed", "Check the selected equipment and manuals.");
      }
      for (const { offer: { source } } of selected) {
        if ("error" in resolveScheduleFile(tx, source.id, source.page)) {
          throw new ConflictError("manual_schedules_changed", "Reopen the source manual.");
        }
      }
      // The exact filing state was reviewed. Link once per new unit, independently of task count.
      for (const unit of others) {
        if (unit.needsManual) linkDocument(tx, userId, {
          attachmentId: unit.fileId, entityKind: "asset", entityId: unit.id, role: "manual",
        });
      }
      const targets = others.map(unit => unit.id);
      if (!input.otherUnitsOnly) targets.unshift(unitId);
      const plans = targets.flatMap(assetId => selected.map(({ offer: { title, source }, choice, procedureId }) => {
        const ref: TargetRef = { assetId, systemId: null, locationId: null };
        const plan = planFields.parse({
          title, target: targetKey(ref), rule: choice.rule, scheduleFormKind: choice.rule.kind, status: "active",
          priority: "normal", assignmentMode: shared ? "shared" : "user", assigneeUserId: shared ? null : userId,
          requiresProfessional: false, materials: [],
        });
        const created = insertScheduledPlan(tx, ctx, plan, ref, procedureId ?? null, { kind: "start_now" });
        if (created.firstDueDate !== choice.due) throw new ConflictError("manual_schedules_changed", "Check the first due date.");
        tx.insert(planFileCitation).values({ planId: created.planId, attachmentId: source.id, page: source.page }).run();
        return { ...created, title, fileId: source.id, assetId, ...(procedureId ? { procedureId } : {}) };
      }));
      tx.insert(receiptTable).values({ key, userId, createdAtMs: ctx.clock.now(),
        responseJson: JSON.stringify({ payloadHash, plans } satisfies ManualScheduleReceipt) }).run();
      return plans;
    }));
    revalidateMaintenance();
    for (const id of new Set(result.map(plan => plan.assetId ?? input.unitId))) revalidatePath(`/equipment/${id}`);
    for (const id of new Set(result.map(plan => plan.fileId))) revalidatePath(`/documents/${id}`);
    if (input.otherUnitsOnly) revalidatePath(`/equipment/${input.unitId}`);
    for (const id of new Set(result.flatMap(plan => plan.procedureId ? [plan.procedureId] : []))) revalidatePath(`/procedures/${id}`);
    if (input.alsoApply) revalidatePath("/documents");
    return result;
  },
);

/**
 * Create a plan and seed its schedule in one transaction, so a plan never exists in a state where
 * nobody has been asked "when was this last done?".
 */
export const createPlan = action(
  z.object({
    plan: planFields,
    seed: seedInput,
    expectedEquipmentStatus: z.literal("installed").optional(),
    expectedAccountId: id.optional(),
    expectedMaterialUnits,
    expectedProcedureVersionId: id.optional(),
    expectedLinkedEquipmentId: id.optional(),
    instructionOriginId: id.optional(),
    sourceFile: planSourceFile.optional(),
    repeatWork: z.strictObject({ completionId: id, review: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
    workRequestId: idempotencyKey.optional(),
    idempotencyKey: idempotencyKey.optional(),
  }).refine(input => !input.workRequestId || (input.expectedAccountId && !input.sourceFile && !input.idempotencyKey), {
    message: "An Add work request needs its original account and a single confirmation key.",
  }).refine(input => !input.repeatWork || (input.workRequestId && !input.expectedLinkedEquipmentId &&
    !input.instructionOriginId && input.plan.rule.kind === input.plan.scheduleFormKind &&
    Boolean(input.plan.procedureId) === Boolean(input.expectedProcedureVersionId)), {
    message: "Start repeated work from one receipt and review the schedule.",
  }).refine(input => !(input.sourceFile && input.idempotencyKey), {
    message: "A schedule from a file uses its own confirmation key.",
  }).refine(input => !input.sourceFile?.fromEquipmentId || input.sourceFile.fromEquipmentId === input.expectedLinkedEquipmentId, {
    message: "The equipment that opened this file must be the linked target.",
  }).refine(input => !input.instructionOriginId || (!input.sourceFile && input.expectedProcedureVersionId &&
    input.instructionOriginId === input.expectedLinkedEquipmentId), {
    message: "The equipment that opened these instructions must be the linked target.",
  }).refine(input => !input.expectedLinkedEquipmentId ||
    ((input.sourceFile || input.expectedProcedureVersionId) &&
      input.plan.target === `asset:${input.expectedLinkedEquipmentId}`), {
    message: "An automatic equipment target needs a source and the matching equipment.",
  }),
  (input, session) => {
    const { plan, seed, sourceFile, workRequestId } = input;
    const userId = session.user.id;
    if ((workRequestId || input.expectedLinkedEquipmentId) && !sourceFile && input.expectedAccountId !== userId) {
      throw new HttpError(403, "plan_linked_account_changed");
    }
    if (input.expectedAccountId && input.expectedAccountId !== userId) throw new HttpError(403, "plan_material_account_changed");
    if (sourceFile && sourceFile.expectedAccountId !== userId) throw new HttpError(403, "plan_file_account_changed");
    const { handle, ctx } = maintenanceContext(userId);
    // Include all parsed plan fields, material lines, starting date and contextual guards.
    const receipt = sourceFile ? {
      key: PLAN_FROM_FILE_RECEIPT_PREFIX + digest([userId, sourceFile.requestId]),
      payloadHash: digest([sourceFile.id, sourceFile.page, plan, seed, input.expectedEquipmentStatus, input.expectedProcedureVersionId,
        ...(input.expectedMaterialUnits?.length ? [input.expectedMaterialUnits] : []),
        ...(input.expectedLinkedEquipmentId ? [input.expectedLinkedEquipmentId] : []),
        ...(sourceFile.fromEquipmentId ? [{ fromEquipmentId: sourceFile.fromEquipmentId }] : []),
        ...(sourceFile.reviewedDuplicate ? [{ reviewedDuplicate: sourceFile.reviewedDuplicate }] : [])]),
    } : workRequestId ? {
      // Share the durable plan receipt namespace, keeping file, batch and Add work requests distinct.
      key: PLAN_FROM_FILE_RECEIPT_PREFIX + "work:" + digest([userId, workRequestId]),
      payloadHash: digest(input),
    } : null;

    const result = domainCall("create_plan", () =>
      writeTx(handle.db, (tx) => {
        if (receipt) {
          const saved = tx.select({ response: receiptTable.responseJson }).from(receiptTable)
            .where(and(eq(receiptTable.key, receipt.key), eq(receiptTable.userId, userId))).get();
          if (saved) {
            const previous = JSON.parse(saved.response) as PlanReceipt;
            if (previous.payloadHash !== receipt.payloadHash) {
              if (workRequestId) {
                throw new ConflictError("plan_work_request_conflict", "This work was already saved with different details.", {
                  planId: previous.result.planId, taskId: previous.oneOff ? previous.result.firstOccurrenceId : null,
                });
              }
              throw new ConflictError("plan_file_request_conflict", "This schedule was already saved with different details.", { planId: previous.result.planId });
            }
            // A failed post-commit refresh may have left these views stale on the first attempt.
            if (plan.materials.length) revalidatePlanSupplies(plan.materials.map(line => line.partId));
            return previous.result;
          }
        }
        if (plan.assignmentMode === "user" && (plan.assigneeUserId ?? null) === null) {
          throw new ValidationError("assignee_required", "pick who this plan is assigned to");
        }
        const ref = resolvePlanTarget(tx, ctx, plan.target);
        if (input.repeatWork) {
          // A lost reply replays above, even if the original receipt was subsequently voided.
          const previous = readRepeatWork(tx, input.repeatWork.completionId);
          if (!previous || previous.review !== input.repeatWork.review) {
            throw new ConflictError("plan_repeat_changed", "Check the previous work before starting another task.");
          }
          const sameTarget = previous.target === targetKey(ref);
          if (!sameTarget && !repeatTarget(tx, ref)) {
            throw new ValidationError(ref.assetId ? "equipment_unavailable" : "plan_target_unavailable", "Choose another target for this work.");
          }
          const taskId = sameTarget && previous.title === plan.title
            ? previous.openTaskId : matchingOpenTask(tx, ref, plan.title);
          if (taskId) throw new ConflictError("plan_repeat_duplicate", "A matching task is already open.", { taskId });
          if (seed.kind === "ask_later") {
            const waitingPlanId = matchingWaitingPlan(tx, ref, plan.title, plan.rule);
            if (waitingPlanId) throw new ConflictError("plan_repeat_duplicate", "A matching schedule is waiting to start.", { waitingPlanId });
          }
        } else if (sourceFile) {
          if (plan.scheduleFormKind === "one_off" || plan.scheduleFormKind !== plan.rule.kind) {
            throw new ValidationError("plan_file_requires_recurrence", "Choose a recurring schedule for this file.");
          }
          const source = resolveScheduleFile(tx, sourceFile.id, sourceFile.page);
          if ("error" in source) throw new ValidationError(source.error, "Reopen the file to review the source.");
          if (!listPlanTargets(tx, ref).length) {
            throw new ValidationError(ref.assetId ? "equipment_unavailable" : "plan_target_unavailable", "Choose another target for this work.");
          }
        } else if (ref.systemId !== null && !activePlanTarget(tx, ref)) {
          // A parked draft can outlive a system, whether selected from the picker or the system page.
          throw new ValidationError("plan_target_unavailable", "Choose another target for this work.");
        } else if (input.expectedEquipmentStatus && ref.assetId !== null) {
          const unit = tx.select({ status: asset.status }).from(asset).where(eq(asset.id, ref.assetId)).get();
          if (unit?.status !== input.expectedEquipmentStatus) throw new ValidationError("equipment_unavailable", "Choose another target for this work.");
        }
        if (plan.assignmentMode === "user" && (!plan.assigneeUserId || !isActiveMember(tx, plan.assigneeUserId))) throw new ValidationError("inactive_assignee", "Choose an active member.");
        assertActiveProvider(tx,plan.defaultProviderId);
        let linkedEquipmentIds: string[] | undefined;
        if (sourceFile && input.expectedProcedureVersionId) {
          // A page suggestion must still cite this page and apply to the chosen unit.
          // The file alone supplies the inferred equipment, even if the steps cite other files.
          const current = plan.procedureId
            ? readPageInstructions(tx, sourceFile.id, sourceFile.page, plan.procedureId)[0] : undefined;
          const applicable = current && (!current.sourceAssetId || current.sourceAssetId === ref.assetId) ? current : null;
          if (applicable?.id !== input.expectedProcedureVersionId) {
            throw new ConflictError("task_instructions_changed", "Review the instructions for this page.", {
              expected: input.expectedProcedureVersionId, current: applicable,
            });
          }
        } else if (input.expectedProcedureVersionId) {
          const source = readProcedureStart(tx, input.expectedProcedureVersionId, input.expectedLinkedEquipmentId ? "choose" : "save");
          if (input.repeatWork && source?.sourceEquipment && source.sourceEquipment.id !== ref.assetId) {
            throw new ConflictError("plan_repeat_instructions_target", "Choose instructions for this equipment or remove them.");
          }
          if (!source || source.procedureId !== plan.procedureId || source.current?.id !== input.expectedProcedureVersionId) {
            throw new ConflictError("task_instructions_changed", "Review the instructions for this task.", {
              expected: input.expectedProcedureVersionId,
              current: source?.procedureId === plan.procedureId ? source?.current ?? null : null,
            });
          }
          linkedEquipmentIds = source.current.linkedEquipmentIds;
        }
        // A filing can change independently of the instructions and the equipment's status.
        // Opening a shared file or its instructions from a specific unit identifies the intended link.
        // Without this context a single matching link must still be the only one.
        if (input.expectedLinkedEquipmentId) {
          const ids = sourceFile ? linkedFileEquipmentIds(tx, sourceFile.id) : linkedEquipmentIds ?? [];
          const origin = sourceFile?.fromEquipmentId ?? input.instructionOriginId;
          if (!ids.includes(input.expectedLinkedEquipmentId) || (!origin && ids.length !== 1)) {
            throw new ConflictError("plan_linked_equipment_changed", "Check which equipment this work applies to.", {
              linkedEquipmentIds: ids,
            });
          }
        }
        const procedureId = assertProcedure(tx, plan.procedureId);
        if (sourceFile) checkFileSchedule(tx, sourceFile, ref, plan);
        const created = insertScheduledPlan(tx, ctx, plan, ref, procedureId, seed, input.expectedMaterialUnits);
        if (sourceFile) {
          tx.insert(planFileCitation).values({ planId: created.planId, attachmentId: sourceFile.id, page: sourceFile.page }).run();
        }
        if (receipt) {
          tx.insert(receiptTable).values({
            key: receipt.key, userId, createdAtMs: ctx.clock.now(),
            responseJson: JSON.stringify({
              payloadHash: receipt.payloadHash, result: created, oneOff: plan.scheduleFormKind === "one_off",
            } satisfies PlanReceipt),
          }).run();
        }
        return created;
      }),
    );
    const assetId = parseTargetValue(plan.target)?.assetId;
    if (assetId) revalidatePath(`/equipment/${assetId}`);
    if (plan.procedureId) revalidatePath(`/procedures/${plan.procedureId}`);
    if (sourceFile) revalidatePath(`/documents/${sourceFile.id}`);
    if (input.repeatWork) revalidatePath(`/history/completions/${input.repeatWork.completionId}`);
    revalidateMaintenance(undefined, result.planId);
    return result;
  },
);

function editPlanTarget(tx: Db, ctx: DomainCtx, existing: TargetRef, requested: string, expected: string | undefined, reviewed: boolean): TargetRef {
  const current = targetKey(existing);
  const conflicting = expected !== undefined && expected !== current;
  if (!reviewed && requested === expected) return existing;
  if (requested === current && !(reviewed && conflicting)) return existing;
  const proposed = resolvePlanTarget(tx, ctx, requested);
  if (targetKey(proposed) === current && !(reviewed && conflicting)) return existing;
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

const editableFields = planFields.omit({ target: true, materials: true });
type EditableFields = z.infer<typeof editableFields>;

// The picker sorts months and omits the default clamp. Compare what the member saw
// without rewriting an untouched rule or counting these as concurrent schedule edits.
function comparableRule({ rule }: EditableFields) {
  if (rule.kind === "fixed_monthly") return { ...rule, months: [...rule.months].sort((a, b) => a - b) };
  if (rule.kind === "interval_from_completion") return { ...rule, clamp: "end_of_month" };
  return rule;
}

/** Targets and supply lists have separate review flows. For other fields, keep changes
 * from another tab unless both people changed the same answer in different ways. */
function mergePlanEdit(existing: PlanRow, expected: EditableFields, requested: z.infer<typeof planFields>) {
  const rule = parseRecurrenceRule(existing.recurrenceJson);
  if (rule.kind === "condition" || existing.scheduleKind === "condition") {
    throw new ConflictError("schedule_changed", "Check the condition on this plan.");
  }
  const current: EditableFields = {
    title: existing.title, description: existing.description, procedureId: existing.procedureId,
    scheduleFormKind: rule.kind, rule,
    assignmentMode: existing.assignmentMode, assigneeUserId: existing.assigneeUserId,
    priority: existing.priority, estimatedMinutes: existing.estimatedMinutes,
    requiresProfessional: existing.requiresProfessional, defaultProviderId: existing.defaultProviderId,
    status: existing.status === "paused" ? "paused" : "active",
  };
  const fields: string[] = [];
  function choose(name: string, read: (values: EditableFields) => unknown) {
    const before = read(expected);
    const after = read(requested);
    const saved = read(current);
    if (isDeepStrictEqual(before, after) || isDeepStrictEqual(saved, after)) return current;
    if (!isDeepStrictEqual(before, saved)) fields.push(name);
    return requested;
  }
  const title = choose("title", p => p.title.trim()).title;
  const description = choose("description", p => p.description?.trim() || null).description;
  const procedureId = choose("procedureId", p => p.procedureId ?? null).procedureId;
  const { scheduleFormKind, rule: nextRule } = choose("schedule", comparableRule);
  const { assignmentMode, assigneeUserId } = choose("assignment", p =>
    [p.assignmentMode, p.assignmentMode === "user" ? p.assigneeUserId : null]);
  const priority = choose("priority", p => p.priority).priority;
  const estimatedMinutes = choose("estimatedMinutes", p => p.estimatedMinutes ?? null).estimatedMinutes;
  const { requiresProfessional, defaultProviderId } = choose("professional", p =>
    [p.requiresProfessional, p.defaultProviderId ?? null]);
  const status = choose("status", p => p.status).status;
  if (fields.length) throw new ConflictError("plan_fields_changed", "Review the changed plan details.", { fields, current });
  return {
    ...requested, title, description, procedureId, scheduleFormKind, rule: nextRule,
    assignmentMode, assigneeUserId, priority, estimatedMinutes, requiresProfessional, defaultProviderId, status,
  };
}

/**
 * The task's saved target and procedure version remain pinned. Its material defaults
 * read the plan's current supply list. Schedule changes apply to the next occurrence.
 */
export const updatePlan = action(
  z.object({
    planId: id,
    plan: planFields,
    expectedTarget: planFields.shape.target.optional(),
    expectedAccountId: id.optional(),
    expectedMaterialUnits,
    expectedMaterials: z.array(materialInput).max(50).optional(),
    targetReviewed: z.boolean().default(false),
    expectedFields: editableFields.optional(),
    editRequestId: idempotencyKey.optional(),
    idempotencyKey: idempotencyKey.optional(),
  }).refine(input => !input.editRequestId || (input.expectedFields && input.expectedAccountId && !input.idempotencyKey), {
    message: "An edit confirmation requires its original plan fields, account and a single request key.",
  }).refine(input => !input.expectedFields || (!input.idempotencyKey &&
    input.expectedFields.scheduleFormKind === input.expectedFields.rule.kind &&
    input.plan.scheduleFormKind === input.plan.rule.kind)),
  (input, session) => {
    const userId = session.user.id;
    if (input.expectedAccountId && input.expectedAccountId !== userId) throw new HttpError(403, "plan_material_account_changed");
    const { handle, ctx } = maintenanceContext(userId);
    const receipt = input.editRequestId ? {
      key: PLAN_FROM_FILE_RECEIPT_PREFIX + "edit:" + digest([userId, input.editRequestId]),
      payloadHash: digest(input),
    } : null;

    domainCall("update_plan", () =>
      writeTx(handle.db, (tx) => {
        if (receipt) {
          const saved = tx.select({ response: receiptTable.responseJson }).from(receiptTable)
            .where(and(eq(receiptTable.key, receipt.key), eq(receiptTable.userId, userId))).get();
          if (saved) {
            const previous = JSON.parse(saved.response) as { payloadHash: string; planId: string };
            if (previous.payloadHash !== receipt.payloadHash) {
              throw new ConflictError("plan_edit_request_conflict", "Check the previously saved changes.", { planId: previous.planId });
            }
            const parts = [...input.plan.materials, ...(input.expectedMaterials ?? [])];
            if (parts.length) revalidatePlanSupplies(parts.map(line => line.partId));
            const priorAsset = input.expectedTarget && parseTargetValue(input.expectedTarget)?.assetId;
            if (priorAsset) revalidatePath(`/equipment/${priorAsset}`);
            if (input.expectedFields?.procedureId) revalidatePath(`/procedures/${input.expectedFields.procedureId}`);
            const open = openOccurrenceOfPlan(tx, input.planId);
            if (open) revalidatePath(`/tasks/${open.id}`);
            refreshPlanSources(tx, input.planId);
            return;
          }
        }
        const existing = loadPlan(tx, input.planId);
        if (existing.status === "cancelled") {
          throw new ConflictError("plan_cancelled", "a cancelled plan cannot be edited");
        }
        const plan = input.expectedFields ? mergePlanEdit(existing, input.expectedFields, input.plan) : input.plan;
        if (plan.assignmentMode === "user" && !plan.assigneeUserId) {
          throw new ValidationError("assignee_required", "pick who this plan is assigned to");
        }
        const ref = editPlanTarget(tx, ctx, existing, plan.target, input.expectedTarget, input.targetReviewed);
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
            // A version pinned to the previous procedure must not supply future tasks.
            pinProcedureVersionId: existing.procedureId === procedureId ? existing.pinProcedureVersionId : null,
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

        writeMaterials(tx, input.planId, plan.materials, input.expectedMaterialUnits, {
          expectedMaterials: input.expectedMaterials,
        });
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
        const open = openOccurrenceOfPlan(tx, input.planId);
        if (open) revalidatePath(`/tasks/${open.id}`);
        else if (plan.status === "active") {
          createOccurrenceForPlan(tx, ctx, input.planId);
        }
        if (existing.assetId && existing.assetId !== ref.assetId) revalidatePath(`/equipment/${existing.assetId}`);
        if (existing.procedureId && procedureId !== existing.procedureId) revalidatePath(`/procedures/${existing.procedureId}`);
        refreshPlanSources(tx, input.planId);
        if (receipt) {
          tx.insert(receiptTable).values({
            key: receipt.key, userId, createdAtMs: now,
            responseJson: JSON.stringify({ payloadHash: receipt.payloadHash, planId: input.planId }),
          }).run();
        }
      }),
    );
    revalidateMaintenance(undefined, input.planId);
    return { planId: input.planId };
  },
);

/** Match the saved target's active state in resolveTargets, using only its primary key inside the write. */
function activePlanTarget(db: Db, ref: TargetRef): boolean {
  if (ref.assetId !== null) return db.select({ status: asset.status }).from(asset).where(eq(asset.id, ref.assetId)).get()?.status === "installed";
  if (ref.systemId !== null) return db.select({ status: system.status }).from(system).where(eq(system.id, ref.systemId)).get()?.status === "active";
  return ref.locationId !== null && !!db.select({ id: location.id }).from(location).where(eq(location.id, ref.locationId)).get();
}

/**
 * Answer "when was this last done?" for a plan that was saved with "ask me later", or re-anchor an
 * existing one. Writes an anchor, never a completion.
 */
export const seedPlan = action(
  z.object({
    planId: id,
    seed: seedInput,
    expectedStart: z.object({ target: planFields.shape.target, rule: recurrenceRuleSchema }).optional(),
    idempotencyKey: idempotencyKey.optional(),
  }),
  (input, session) => {
    const { handle, ctx } = maintenanceContext(session.user.id);
    const result = domainCall("seed_plan", () =>
      writeTx(handle.db, (tx) => {
        const plan = loadPlan(tx, input.planId);
        const firstStart = plan.scheduleAnchorSource === "none" && plan.scheduleAnchorDate === null && input.seed.kind !== "ask_later";
        if ((input.expectedStart || firstStart) && !activePlanTarget(tx, plan)) {
          throw new ConflictError("plan_start_target_inactive", "Choose an active target before starting the schedule.");
        }
        if (input.expectedStart) {
          if (!plansWaitingForStart(tx, [plan]).has(plan.id)) {
            throw new ConflictError("plan_start_changed", "This plan is no longer waiting for a starting point.");
          }
          if (targetKey(plan) !== input.expectedStart.target ||
              !isDeepStrictEqual(parseRecurrenceRule(plan.recurrenceJson), input.expectedStart.rule)) {
            throw new ConflictError("plan_start_context_changed", "Review the changed target or schedule.");
          }
        }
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
  const plan = db.select({ assetId: maintenancePlan.assetId, procedureId: maintenancePlan.procedureId, fileId: planFileCitation.attachmentId }).from(maintenancePlan)
    .leftJoin(planFileCitation, eq(planFileCitation.planId, maintenancePlan.id))
    .where(eq(maintenancePlan.id, planId)).get();
  if (plan?.assetId) revalidatePath(`/equipment/${plan.assetId}`);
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
    firstDueDate: localDate.optional(),
    count: z.number().int().min(1).max(6).optional(),
  }).refine(input => input.firstDueDate === undefined || input.rule.kind === "interval_from_completion", {
    message: "Only an interval from completion can start with an explicit first due date.",
  }),
  (input, session) => {
    const { settings, nowMs, today } = maintenanceContext(session.user.id);
    const preview = previewDueDates({
      rule: input.rule,
      anchorDate: input.anchorDate ?? null,
      firstDueDate: input.firstDueDate,
      nowMs,
      tz: settings.timezone,
      count: input.count ?? 3,
    });
    return { ...preview, today, tz: settings.timezone };
  },
);
