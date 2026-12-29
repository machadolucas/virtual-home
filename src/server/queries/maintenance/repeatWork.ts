import "server-only";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import type { Db } from "@/db/client";
import { equipmentDirectoryLocationId } from "@/db/equipmentLocation";
import { asset, system } from "@/db/schema/assets";
import { completion, maintenanceOccurrence as task, maintenancePlan } from "@/db/schema/maintenance";
import { procedure, procedureVersion } from "@/db/schema/procedures";
import { parseRecurrenceRule, type RecurrenceRule } from "@/domain/recurrence";
import { plansWaitingForStart } from "./planSetup";
import { listPlanTargets, targetKey, type TargetRef } from "./targets";

export interface RepeatWork {
  completionId: string;
  title: string;
  target: string;
  procedureVersionId: string | null;
  omittedInstructions: boolean;
  openTaskId: string | null;
  review: string;
}

const workTitle = (text: string) => text.trim().normalize("NFC").toLowerCase().replace(/\s+/gu, " ");

function onTarget(table: typeof task | typeof maintenancePlan, ref: TargetRef) {
  return ref.assetId ? eq(table.assetId, ref.assetId)
    : ref.systemId ? eq(table.systemId, ref.systemId) : eq(table.locationId, ref.locationId!);
}

/** Match only the same work on the same target. Keep the oldest due date first. */
export function matchingOpenTask(db: Db, ref: TargetRef, title: string) {
  const expected = workTitle(title);
  return db.select({ id: task.id, title: task.title }).from(task)
    .where(and(onTarget(task, ref), inArray(task.status, ["pending", "due"])))
    .orderBy(asc(task.dueDate), asc(task.id)).all()
    .find(row => workTitle(row.title) === expected)?.id ?? null;
}

/** Ask later leaves no open task. Match the actual interval before pointing to a waiting plan. */
export function matchingWaitingPlan(db: Db, ref: TargetRef, title: string, rule: RecurrenceRule) {
  const expected = workTitle(title);
  const plans = db.select({
    id: maintenancePlan.id, title: maintenancePlan.title, status: maintenancePlan.status,
    scheduleKind: maintenancePlan.scheduleKind, recurrenceJson: maintenancePlan.recurrenceJson,
    scheduleAnchorDate: maintenancePlan.scheduleAnchorDate, scheduleAnchorSource: maintenancePlan.scheduleAnchorSource,
  }).from(maintenancePlan)
    .where(and(onTarget(maintenancePlan, ref), eq(maintenancePlan.status, "paused"), isNull(maintenancePlan.lastCompletionId)))
    .orderBy(asc(maintenancePlan.id)).all()
    .filter(plan => workTitle(plan.title) === expected);
  const waiting = plansWaitingForStart(db, plans);
  return plans.find(plan => waiting.has(plan.id) && isDeepStrictEqual(parseRecurrenceRule(plan.recurrenceJson), rule))?.id;
}

/** Keep this review tied to the unit serviced, even if a replacement has the same name. */
export function repeatTarget(db: Db, ref: TargetRef) {
  if (ref.assetId) return db.select({
    name: asset.name, locationId: equipmentDirectoryLocationId, manufacturer: asset.manufacturer, model: asset.modelName,
  }).from(asset)
    .where(and(eq(asset.id, ref.assetId), eq(asset.status, "installed"), isNull(asset.replacedByAssetId))).get();
  if (ref.systemId) return db.select({ name: system.name, kind: system.kind }).from(system)
    .where(and(eq(system.id, ref.systemId), eq(system.status, "active"))).get();
  // The target picker excludes ambiguous property roots.
  return listPlanTargets(db, ref).find(option => option.value === targetKey(ref));
}

/** Only a completed one-time task can suggest new work. Read the occurrence snapshot,
 * never the plan's editable title or the latest instructions in place of historical ones. */
export function readRepeatWork(db: Db, completionId: string): RepeatWork | null {
  const row = db.select({
    id: task.id, source: task.source, planId: task.planId, title: task.title,
    assetId: task.assetId, systemId: task.systemId, locationId: task.locationId,
    versionId: task.procedureVersionId, receiptVersionId: completion.procedureVersionId,
    completedAtMs: completion.completedAtMs, receiptAssetId: completion.assetId, receiptPlanId: completion.planId,
  }).from(completion).innerJoin(task, eq(completion.occurrenceId, task.id))
    .where(and(eq(completion.id, completionId), eq(task.completionId, completionId), eq(task.status, "completed"),
      eq(completion.outcome, "done"), eq(completion.isReplacement, false), isNull(completion.voidedAtMs))).get();
  if (!row || row.receiptAssetId !== row.assetId || row.receiptPlanId !== row.planId ||
      row.receiptVersionId !== row.versionId || [row.assetId, row.systemId, row.locationId].filter(Boolean).length !== 1) return null;

  if (row.planId !== null) {
    const plan = db.select({
      rule: maintenancePlan.recurrenceJson, assetId: maintenancePlan.assetId,
      systemId: maintenancePlan.systemId, locationId: maintenancePlan.locationId,
    }).from(maintenancePlan).where(and(eq(maintenancePlan.id, row.planId),
      eq(maintenancePlan.status, "active"), eq(maintenancePlan.scheduleKind, "one_off"),
      eq(maintenancePlan.lastCompletionId, completionId))).get();
    if (row.source !== "plan" || !plan || plan.assetId !== row.assetId ||
        plan.systemId !== row.systemId || plan.locationId !== row.locationId) return null;
    try {
      if (parseRecurrenceRule(plan.rule).kind !== "one_off") return null;
    } catch { return null; }
    // A recurring plan can be edited to "once" after it has already generated follow-ups.
    if (db.select({ id: task.id }).from(task).where(and(eq(task.planId, row.planId), ne(task.id, row.id))).get()) return null;
  } else if (row.source !== "manual") return null;

  const target = targetKey(row);
  const active = repeatTarget(db, row);
  if (!target || !active) return null;
  const instructions = row.versionId && db.select({ unit: procedure.sourceAssetId }).from(procedureVersion)
    .innerJoin(procedure, eq(procedureVersion.procedureId, procedure.id))
    .where(and(eq(procedureVersion.id, row.versionId), eq(procedure.currentVersionId, row.versionId),
      eq(procedureVersion.status, "published"), isNull(procedure.archivedAtMs))).get();
  const procedureVersionId = instructions && (!instructions.unit || instructions.unit === row.assetId) ? row.versionId : null;
  // Another member can both create and finish the work while a draft is open.
  // Ordered receipt IDs also catch backdated work and completions at the same instant.
  const title = workTitle(row.title);
  const completed = db.select({ id: task.completionId, title: task.title }).from(task)
    .where(and(onTarget(task, row), eq(task.status, "completed")))
    .orderBy(asc(task.id)).all().filter(item => workTitle(item.title) === title).map(item => item.id);
  // A publication can change during editing. The form reviews its version independently.
  const review = createHash("sha256").update(JSON.stringify([completionId, row, active, completed])).digest("hex");
  return { completionId, title: row.title, target, procedureVersionId,
    omittedInstructions: !!row.versionId && !procedureVersionId,
    openTaskId: matchingOpenTask(db, row, row.title), review };
}
