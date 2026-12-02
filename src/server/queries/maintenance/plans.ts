import "server-only";
import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { part, type PartUnit } from "@/db/schema/inventory";
import {
  completion,
  maintenanceOccurrence,
  maintenancePlan,
  planMaterial,
  serviceProvider,
  type PlanStatus,
  type Priority,
  type ScheduleKind,
} from "@/db/schema/maintenance";
import { procedure, procedureVersion } from "@/db/schema/procedures";
import { availableMilli } from "@/domain/inventory";
import { describeStoredRule, parseRecurrenceRule, type RecurrenceRule } from "@/domain/recurrence";
import type { LocalDate } from "@/domain/time";
import type { MaterialLine } from "@/features/maintenance/materials";
import { needsPlanStartingPoint } from "./planSetup";
import { readGenerationNote } from "./today";
import { resolveTargets, targetOf, type TaskTarget } from "./targets";
import { publishedVersion, readLinkedEquipmentByVersion, type PublishedVersion } from "./procedureStart";

export interface PlanListRow {
  id: string;
  title: string;
  status: PlanStatus;
  scheduleKind: ScheduleKind;
  ruleText: string;
  priority: Priority;
  assignmentMode: "user" | "shared";
  assigneeUserId: string | null;
  requiresProfessional: boolean;
  target: TaskTarget | null;
  procedureTitle: string | null;
  /** The plan's single open occurrence, if it has one (`ux_occ_open_per_plan` allows one). */
  openOccurrence: { id: string; dueDate: LocalDate; status: "pending" | "due" } | null;
  scheduleAnchorDate: LocalDate | null;
  scheduleAnchorSource: string;
  /** Set when the plan is waiting for someone to answer "when was this last done?" (§2.4). */
  needsSetup: boolean;
  lastCompletedOn: LocalDate | null;
}

const planReceiptFields = {
  id: completion.id,
  completedLocalDate: completion.completedLocalDate,
  completedAtPrecision: completion.completedAtPrecision,
  completedAtMs: completion.completedAtMs,
  outcome: completion.outcome,
  voidedAtMs: completion.voidedAtMs,
};
type PlanReceipt = Pick<typeof completion.$inferSelect, keyof typeof planReceiptFields>;

export interface ListedPlan extends PlanListRow {
  lastCompletion: PlanReceipt | null;
  closedOneTimeTask: ClosedOneTimeTask | null;
}

export interface ClosedOneTimeTask {
  id: string;
  title: string;
  planId: string;
  assetId: string | null;
  status: "completed" | "skipped" | "cancelled";
  closedAtMs: number | null;
  receipt: PlanReceipt | null;
}

export function loadClosedOneTimeTasks(db: Db, assetId?: string) {
  // A plan stays active after its one-time task closes. Use the actual occurrence as evidence.
  const open = alias(maintenanceOccurrence, "open_for_plan");
  const closedRows = db
    .select({
      planId: maintenancePlan.id,
      id: maintenanceOccurrence.id,
      title: maintenanceOccurrence.title,
      assetId: maintenanceOccurrence.assetId,
      status: maintenanceOccurrence.status,
      closedAtMs: maintenanceOccurrence.closedAtMs,
      receipt: planReceiptFields,
    })
    .from(maintenancePlan)
    .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.planId, maintenancePlan.id))
    .leftJoin(open, and(eq(open.planId, maintenancePlan.id), inArray(open.status, ["pending", "due"])))
    .leftJoin(completion, eq(completion.id, maintenanceOccurrence.completionId))
    .where(and(
      eq(maintenancePlan.scheduleKind, "one_off"),
      isNull(open.id),
      assetId === undefined ? undefined : or(eq(maintenancePlan.assetId, assetId), eq(maintenanceOccurrence.assetId, assetId)),
      inArray(maintenanceOccurrence.status, ["completed", "skipped", "cancelled"]),
    ))
    .orderBy(desc(maintenanceOccurrence.closedAtMs), desc(maintenanceOccurrence.id))
    .all();
  const closedByPlan = new Map<string, ClosedOneTimeTask>();
  for (const task of closedRows) {
    if (closedByPlan.has(task.planId)) continue;
    if (task.status === "pending" || task.status === "due") continue;
    closedByPlan.set(task.planId, { ...task, status: task.status });
  }
  return closedByPlan;
}

export function loadPlans(db: Db, includeCancelled = false): ListedPlan[] {
  const rows = db
    .select({
      id: maintenancePlan.id,
      title: maintenancePlan.title,
      status: maintenancePlan.status,
      scheduleKind: maintenancePlan.scheduleKind,
      recurrenceJson: maintenancePlan.recurrenceJson,
      priority: maintenancePlan.priority,
      assignmentMode: maintenancePlan.assignmentMode,
      assigneeUserId: maintenancePlan.assigneeUserId,
      requiresProfessional: maintenancePlan.requiresProfessional,
      assetId: maintenancePlan.assetId,
      systemId: maintenancePlan.systemId,
      locationId: maintenancePlan.locationId,
      procedureId: maintenancePlan.procedureId,
      scheduleAnchorDate: maintenancePlan.scheduleAnchorDate,
      scheduleAnchorSource: maintenancePlan.scheduleAnchorSource,
      lastCompletion: planReceiptFields,
    })
    .from(maintenancePlan)
    .leftJoin(completion, eq(completion.id, maintenancePlan.lastCompletionId))
    .where(
      includeCancelled ? undefined : inArray(maintenancePlan.status, ["active", "paused"]),
    )
    .orderBy(asc(maintenancePlan.title))
    .all();

  if (rows.length === 0) return [];
  const targets = resolveTargets(db, rows);

  const procedureIds = [
    ...new Set(rows.map((row) => row.procedureId).filter((id): id is string => id !== null)),
  ];
  const procedures =
    procedureIds.length === 0
      ? []
      : db
          .select({ id: procedure.id, title: procedure.title })
          .from(procedure)
          .where(inArray(procedure.id, procedureIds))
          .all();
  const procedureById = new Map(procedures.map((row) => [row.id, row.title]));

  const openRows = db
    .select({
      id: maintenanceOccurrence.id,
      planId: maintenanceOccurrence.planId,
      dueDate: maintenanceOccurrence.dueDate,
      status: maintenanceOccurrence.status,
    })
    .from(maintenanceOccurrence)
    .where(inArray(maintenanceOccurrence.status, ["pending", "due"]))
    .all();
  const openByPlan = new Map<string, { id: string; dueDate: LocalDate; status: "pending" | "due" }>();
  for (const row of openRows) {
    if (row.planId === null) continue;
    if (row.status !== "pending" && row.status !== "due") continue;
    openByPlan.set(row.planId, { id: row.id, dueDate: row.dueDate, status: row.status });
  }

  const closedByPlan = loadClosedOneTimeTasks(db);

  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    scheduleKind: row.scheduleKind,
    ruleText: describeStoredRule(row.recurrenceJson),
    priority: row.priority,
    assignmentMode: row.assignmentMode,
    assigneeUserId: row.assigneeUserId,
    requiresProfessional: row.requiresProfessional,
    target: targetOf(targets, row),
    procedureTitle: row.procedureId === null ? null : (procedureById.get(row.procedureId) ?? null),
    openOccurrence: openByPlan.get(row.id) ?? null,
    scheduleAnchorDate: row.scheduleAnchorDate,
    scheduleAnchorSource: row.scheduleAnchorSource,
    needsSetup: targetOf(targets, row)?.active === true && needsPlanStartingPoint(row, openByPlan.has(row.id) || closedByPlan.has(row.id)),
    lastCompletedOn: row.lastCompletion?.completedLocalDate ?? null,
    lastCompletion: row.lastCompletion,
    closedOneTimeTask: closedByPlan.get(row.id) ?? null,
  }));
}

export interface PlanDetail extends PlanListRow {
  /** Original chosen deadline when the plan's first task is still open. */
  chosenFirstDue: LocalDate | null;
  needsActiveTargetForSetup: boolean;
  lastCompletion: PlanReceipt | null;
  description: string | null;
  estimatedMinutes: number | null;
  defaultProviderId: string | null;
  procedureId: string | null;
  pinProcedureVersionId: string | null;
  scheduleAnchorNote: string | null;
  cancelledAtMs: number | null;
  cancelReason: string | null;
  rule: RecurrenceRule | null;
  materials: MaterialLine[];
  /** Every occurrence of the plan, newest due date first — the plan's own history. */
  occurrences: PlanOccurrenceRow[];
  assetId: string | null;
  systemId: string | null;
  locationId: string | null;
}

export interface PlanOccurrenceRow {
  id: string;
  status: "pending" | "due" | "completed" | "skipped" | "cancelled";
  dueDate: LocalDate;
  originalDueDate: LocalDate;
  closedAtMs: number | null;
  closeReason: string | null;
  blockedReason: string | null;
  completionId: string | null;
  receipt: PlanReceipt | null;
}

export function loadPlanDetail(db: Db, planId: string): PlanDetail | null {
  const row = db.select().from(maintenancePlan).where(eq(maintenancePlan.id, planId)).get();
  if (!row) return null;
  const targets = resolveTargets(db, [row]);

  const procedureTitle =
    row.procedureId === null
      ? null
      : (db
          .select({ title: procedure.title })
          .from(procedure)
          .where(eq(procedure.id, row.procedureId))
          .get()?.title ?? null);

  const open = db
    .select({
      id: maintenanceOccurrence.id,
      generationNoteJson: maintenanceOccurrence.generationNoteJson,
      originalDueDate: maintenanceOccurrence.originalDueDate,
      dueDate: maintenanceOccurrence.dueDate,
      status: maintenanceOccurrence.status,
    })
    .from(maintenanceOccurrence)
    .where(
      and(
        eq(maintenanceOccurrence.planId, planId),
        inArray(maintenanceOccurrence.status, ["pending", "due"]),
      ),
    )
    .get();

  const occurrences = db
    .select({
      id: maintenanceOccurrence.id,
      status: maintenanceOccurrence.status,
      dueDate: maintenanceOccurrence.dueDate,
      originalDueDate: maintenanceOccurrence.originalDueDate,
      closedAtMs: maintenanceOccurrence.closedAtMs,
      closeReason: maintenanceOccurrence.closeReason,
      blockedReason: maintenanceOccurrence.blockedReason,
      completionId: maintenanceOccurrence.completionId,
      receipt: planReceiptFields,
    })
    .from(maintenanceOccurrence)
    .leftJoin(completion, eq(completion.id, maintenanceOccurrence.completionId))
    .where(eq(maintenanceOccurrence.planId, planId))
    .orderBy(desc(maintenanceOccurrence.dueDate))
    .limit(50)
    .all();

  const lastCompletion =
    row.lastCompletionId === null
      ? null
      : (db
          .select(planReceiptFields)
          .from(completion)
          .where(eq(completion.id, row.lastCompletionId))
          .get() ?? null);

  const target = targetOf(targets, row);
  const unstarted = needsPlanStartingPoint(row, !!open || (row.scheduleKind === "one_off" && occurrences.length > 0));
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status,
    scheduleKind: row.scheduleKind,
    ruleText: describeStoredRule(row.recurrenceJson),
    rule: safeRule(row.recurrenceJson),
    chosenFirstDue: open && readGenerationNote(open.generationNoteJson).seedKind === "first_due_date" ? open.originalDueDate : null,
    priority: row.priority,
    assignmentMode: row.assignmentMode,
    assigneeUserId: row.assigneeUserId,
    requiresProfessional: row.requiresProfessional,
    defaultProviderId: row.defaultProviderId,
    estimatedMinutes: row.estimatedMinutes,
    procedureId: row.procedureId,
    pinProcedureVersionId: row.pinProcedureVersionId,
    procedureTitle,
    target,
    assetId: row.assetId,
    systemId: row.systemId,
    locationId: row.locationId,
    openOccurrence:
      open && (open.status === "pending" || open.status === "due")
        ? { id: open.id, dueDate: open.dueDate, status: open.status }
        : null,
    scheduleAnchorDate: row.scheduleAnchorDate,
    scheduleAnchorSource: row.scheduleAnchorSource,
    scheduleAnchorNote: row.scheduleAnchorNote,
    needsSetup: unstarted && target?.active === true,
    needsActiveTargetForSetup: unstarted && target?.active !== true,
    cancelledAtMs: row.cancelledAtMs,
    cancelReason: row.cancelReason,
    lastCompletion,
    lastCompletedOn: lastCompletion?.completedLocalDate ?? null,
    materials: loadPlanMaterialLines(db, planId),
    occurrences,
  };
}

function loadPlanMaterialLines(db: Db, planId: string): MaterialLine[] {
  return db
    .select({
      partId: planMaterial.partId,
      qtyMilli: planMaterial.qtyMilli,
      isRequired: planMaterial.isRequired,
      partName: part.name,
      spec: part.spec,
      unit: part.unit,
      trackingMode: part.trackingMode,
    })
    .from(planMaterial)
    .innerJoin(part, eq(planMaterial.partId, part.id))
    .where(eq(planMaterial.planId, planId))
    .orderBy(asc(part.name))
    .all()
    .map((row) => ({
      partId: row.partId,
      partName: row.partName,
      spec: row.spec,
      unit: row.unit,
      trackingMode: row.trackingMode,
      expectedQtyMilli: row.qtyMilli,
      isRequired: row.isRequired,
      source: "plan" as const,
      availableMilli: availableMilli(db, row.partId),
    }));
}

function safeRule(json: string): RecurrenceRule | null {
  try {
    return parseRecurrenceRule(json);
  } catch {
    return null;
  }
}

export interface ProcedureOption {
  value: string;
  label: string;
  hint: string;
  published: PublishedVersion | null;
}

/** Published procedures, for the plan wizard's "instructions" step. */
export function loadProcedureOptions(db: Db, options?: { includeLinkedEquipment: boolean }): ProcedureOption[] {
  const linked = options?.includeLinkedEquipment ? readLinkedEquipmentByVersion(db, "current") : undefined;
  return db
    .select({
      id: procedure.id,
      title: procedure.title,
      summary: procedure.summary,
      currentVersionId: procedure.currentVersionId,
      version: procedureVersion.version,
    })
    .from(procedure)
    .leftJoin(procedureVersion, and(eq(procedure.currentVersionId, procedureVersion.id),
      eq(procedureVersion.procedureId, procedure.id), eq(procedureVersion.status, "published")))
    .where(isNull(procedure.archivedAtMs))
    .orderBy(asc(procedure.title))
    .all()
    .map((row) => ({
      value: row.id,
      label: row.title,
      published: row.currentVersionId !== null && row.version !== null
        ? publishedVersion(row.currentVersionId, row.version, linked) : null,
      hint:
        row.version === null
          ? "No published version yet — tasks will have no instructions"
          : [`v${row.version}`, row.summary].filter(Boolean).join(" · "),
    }));
}

export interface PartOption {
  value: string;
  label: string;
  hint: string;
  unit: PartUnit;
}

/** Part search for the "required materials" step and the completion form. */
export function listMaterialOptions(db: Db): PartOption[] {
  const rows = db
    .select({
      id: part.id,
      name: part.name,
      spec: part.spec,
      unit: part.unit,
      manufacturer: part.manufacturer,
      productCode: part.productCode,
    })
    .from(part)
    .where(isNull(part.archivedAtMs))
    .orderBy(asc(part.name))
    .all();

  return rows.map((row) => ({
    value: row.id,
    label: row.name,
    unit: row.unit,
    hint: [row.spec, [row.manufacturer, row.productCode].filter(Boolean).join(" "), row.unit]
      .filter((piece): piece is string => typeof piece === "string" && piece.length > 0)
      .join(" · "),
  }));
}

export interface ProviderOption {
  id: string;
  name: string;
  trade: string | null;
  phone: string | null;
  email: string | null;
  isPreferred: boolean;
}

export function loadProviders(db: Db): ProviderOption[] {
  return db
    .select({
      id: serviceProvider.id,
      name: serviceProvider.name,
      trade: serviceProvider.trade,
      phone: serviceProvider.phone,
      email: serviceProvider.email,
      isPreferred: serviceProvider.isPreferred,
    })
    .from(serviceProvider)
    .where(isNull(serviceProvider.archivedAtMs))
    .orderBy(desc(serviceProvider.isPreferred), asc(serviceProvider.name))
    .all();
}
