import "server-only";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { maintenancePlan as plan, planFileCitation } from "@/db/schema/maintenance";
import { describeStoredRule } from "@/domain/recurrence";
import { resolveTargets, targetOf } from "./targets";

type ScheduleSource = { fileId: string } | { procedureId: string; sourceAssetId: string | null };

/** A plan follows its procedure across versions; a directly cited file and page stay fixed. */
export function readSourceSchedules(db: Db, source: ScheduleSource) {
  const fields = {
    id: plan.id, title: plan.title, status: plan.status, rule: plan.recurrenceJson,
    assetId: plan.assetId, systemId: plan.systemId, locationId: plan.locationId,
    anchorSource: plan.scheduleAnchorSource, anchorDate: plan.scheduleAnchorDate,
  };
  const recurring = and(inArray(plan.status, ["active", "paused"]),
    inArray(plan.scheduleKind, ["interval_from_completion", "fixed_calendar", "seasonal_window"]));
  const rows = "fileId" in source
    ? db.select({ ...fields, page: planFileCitation.page }).from(planFileCitation)
      .innerJoin(plan, eq(plan.id, planFileCitation.planId))
      .where(and(eq(planFileCitation.attachmentId, source.fileId), recurring))
      .orderBy(asc(planFileCitation.page), asc(plan.title), asc(plan.id)).all()
    : db.select({ ...fields, page: sql<null>`null` }).from(plan)
      .where(and(eq(plan.procedureId, source.procedureId), recurring))
      .orderBy(...(source.sourceAssetId ? [desc(eq(plan.assetId, source.sourceAssetId))] : []), asc(plan.title), asc(plan.id)).all();
  if (!rows.length) return [];
  const targets = resolveTargets(db, rows);
  return rows.map(row => {
    const target = targetOf(targets, row);
    return {
      id: row.id, title: row.title, paused: row.status === "paused",
      needsSetup: row.anchorSource === "none" && row.anchorDate === null,
      recurrence: describeStoredRule(row.rule), target: target?.name ?? null, context: target?.context ?? null,
      ...("fileId" in source ? { page: row.page } : {}),
    };
  });
}
