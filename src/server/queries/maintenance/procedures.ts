import "server-only";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, system } from "@/db/schema/assets";
import { location } from "@/db/schema/model";
import { maintenanceOccurrence, maintenancePlan } from "@/db/schema/maintenance";
import { procedure, procedureReference, procedureVersion } from "@/db/schema/procedures";
import { describeStoredRule } from "@/domain/recurrence";
import { resolveTargets, targetOf } from "./targets";
import { loadFrozenProcedure, loadProcedureMaterials, type FrozenProcedure } from "./task";
import type { MaterialLine } from "@/features/maintenance/materials";

export interface ProcedureListRow {
  id: string;
  title: string;
  slug: string;
  summary: string | null;
  defaultEffortMinutes: number | null;
  currentVersionId: string | null;
  currentVersion: number | null;
  publishedAtMs: number | null;
  /** A draft exists and is being edited. */
  draftVersionId: string | null;
  draftVersion: number | null;
  /** How many active plans point at this procedure — deleting is never offered, this explains why. */
  planCount: number;
  archivedAtMs: number | null;
}

export function currentInstructionsUsingFile(db: Db, fileId: string) {
  return db.selectDistinct({ id: procedure.id, title: procedure.title })
    .from(procedureReference)
    .innerJoin(procedureVersion, eq(procedureVersion.id, procedureReference.versionId))
    .innerJoin(procedure, and(eq(procedure.id, procedureVersion.procedureId), eq(procedure.currentVersionId, procedureVersion.id)))
    .where(and(eq(procedureReference.attachmentId, fileId), eq(procedureVersion.status, "published"), isNull(procedure.archivedAtMs)))
    .orderBy(asc(procedure.title), asc(procedure.id)).all();
}

export function loadProcedures(db: Db, includeArchived = false): ProcedureListRow[] {
  const rows = db
    .select({
      id: procedure.id,
      title: procedure.title,
      slug: procedure.slug,
      summary: procedure.summary,
      defaultEffortMinutes: procedure.defaultEffortMinutes,
      currentVersionId: procedure.currentVersionId,
      archivedAtMs: procedure.archivedAtMs,
    })
    .from(procedure)
    .where(includeArchived ? undefined : isNull(procedure.archivedAtMs))
    .orderBy(asc(procedure.title))
    .all();

  const versions = db
    .select({
      id: procedureVersion.id,
      procedureId: procedureVersion.procedureId,
      version: procedureVersion.version,
      status: procedureVersion.status,
      publishedAtMs: procedureVersion.publishedAtMs,
    })
    .from(procedureVersion)
    .all();

  const plans = db
    .select({ procedureId: maintenancePlan.procedureId, status: maintenancePlan.status })
    .from(maintenancePlan)
    .all();

  return rows.map((row) => {
    const mine = versions.filter((version) => version.procedureId === row.id);
    const current = mine.find((version) => version.id === row.currentVersionId) ?? null;
    const draft = mine.find((version) => version.status === "draft") ?? null;
    return {
      ...row,
      currentVersion: current?.version ?? null,
      publishedAtMs: current?.publishedAtMs ?? null,
      draftVersionId: draft?.id ?? null,
      draftVersion: draft?.version ?? null,
      planCount: plans.filter(
        (plan) => plan.procedureId === row.id && plan.status !== "cancelled",
      ).length,
    };
  });
}

export interface ProcedureVersionSummary {
  id: string;
  version: number;
  status: "draft" | "published" | "superseded";
  publishedAtMs: number | null;
  publishedBy: string | null;
  changeNote: string | null;
  createdAtMs: number;
}

export interface ProcedureDetail {
  id: string;
  sourceEquipment: { id: string; name: string } | null;
  title: string;
  slug: string;
  summary: string | null;
  defaultEffortMinutes: number | null;
  currentVersionId: string | null;
  archivedAtMs: number | null;
  /** Every version, newest first, for the history panel. */
  versions: ProcedureVersionSummary[];
  /** The requested published version, or the current one when no version was requested. */
  shown: FrozenProcedure | null;
  shownMaterials: MaterialLine[];
  /** Canonical records can edit their draft or start from the published version. */
  editor: { version: FrozenProcedure; materials: MaterialLine[] } | null;
  openTasks: {
    id: string; title: string; dueDate: string; version: number;
    equipment: string | null; system: string | null; place: string | null;
  }[];
  schedules: ReturnType<typeof procedureSchedules>;
}

/** A plan follows the procedure across versions; an occurrence freezes the version actually used. */
function procedureSchedules(db: Db, procedureId: string, sourceAssetId: string | null) {
  const plan = maintenancePlan;
  const sourceFirst = sourceAssetId ? [desc(eq(plan.assetId, sourceAssetId))] : [];
  const rows = db.select({
    id: plan.id, title: plan.title, status: plan.status, rule: plan.recurrenceJson,
    assetId: plan.assetId, systemId: plan.systemId, locationId: plan.locationId,
    anchorSource: plan.scheduleAnchorSource, anchorDate: plan.scheduleAnchorDate,
  }).from(plan).where(and(eq(plan.procedureId, procedureId), inArray(plan.status, ["active", "paused"]),
    inArray(plan.scheduleKind, ["interval_from_completion", "fixed_calendar", "seasonal_window"])))
    .orderBy(...sourceFirst, asc(plan.title), asc(plan.id)).all();
  if (!rows.length) return [];
  const targets = resolveTargets(db, rows);
  return rows.map(row => {
    const target = targetOf(targets, row);
    return {
      id: row.id, title: row.title, paused: row.status === "paused",
      needsSetup: row.anchorSource === "none" && row.anchorDate === null,
      recurrence: describeStoredRule(row.rule), target: target?.name ?? null, context: target?.context ?? null,
    };
  });
}

export function loadProcedureDetail(
  db: Db,
  procedureId: string,
  versionId?: string,
): ProcedureDetail | null {
  const row = db.select().from(procedure).where(eq(procedure.id, procedureId)).get();
  if (!row) return null;

  const versions = db
    .select({
      id: procedureVersion.id,
      version: procedureVersion.version,
      status: procedureVersion.status,
      publishedAtMs: procedureVersion.publishedAtMs,
      publishedBy: procedureVersion.publishedBy,
      changeNote: procedureVersion.changeNote,
      createdAtMs: procedureVersion.createdAtMs,
    })
    .from(procedureVersion)
    .where(eq(procedureVersion.procedureId, procedureId))
    .orderBy(desc(procedureVersion.version))
    .all();

  const draft = versions.find((version) => version.status === "draft");
  const shownId = versions.find((version) =>
    version.id === (versionId ?? row.currentVersionId) && version.status !== "draft",
  )?.id ?? null;
  const shown = loadFrozenProcedure(db, shownId);
  const shownMaterials = shownId === null ? [] : loadProcedureMaterials(db, shownId);
  const editorId = versionId === undefined ? draft?.id ?? shownId : null;
  const editVersion = editorId === shownId ? shown : loadFrozenProcedure(db, editorId);
  const editor = editVersion === null ? null : {
    version: editVersion,
    materials: editVersion.versionId === shownId ? shownMaterials : loadProcedureMaterials(db, editVersion.versionId),
  };

  // Follow the version stored on the actual task, including when its plan later changes.
  const task = maintenanceOccurrence;
  const openTasks = shown === null ? [] : db.select({
    id: task.id, title: task.title, dueDate: task.dueDate, version: procedureVersion.version,
    equipment: asset.name, system: system.name, place: location.name,
  }).from(task)
    .innerJoin(procedureVersion, eq(procedureVersion.id, task.procedureVersionId))
    .leftJoin(asset, eq(asset.id, task.assetId))
    .leftJoin(system, eq(system.id, task.systemId))
    .leftJoin(location, eq(location.id, task.locationId))
    .where(and(eq(procedureVersion.procedureId, procedureId), isNull(task.closedAtMs),
      versionId === undefined ? undefined : eq(procedureVersion.id, versionId)))
    .orderBy(asc(task.dueDate), asc(task.title), asc(task.id)).all();

  return {
    id: row.id,
    sourceEquipment: row.sourceAssetId === null ? null : db.select({ id: asset.id, name: asset.name })
      .from(asset).where(eq(asset.id, row.sourceAssetId)).get() ?? null,
    title: row.title,
    slug: row.slug,
    summary: row.summary,
    defaultEffortMinutes: row.defaultEffortMinutes,
    currentVersionId: row.currentVersionId,
    archivedAtMs: row.archivedAtMs,
    versions,
    shown,
    shownMaterials,
    editor,
    openTasks,
    schedules: versionId === undefined && row.archivedAtMs === null && shown?.status === "published"
      ? procedureSchedules(db, procedureId, row.sourceAssetId) : [],
  };
}
