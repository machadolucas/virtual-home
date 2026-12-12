import "server-only";
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, assetPlacement, attachment, attachmentLink, maintenanceOccurrence, modelRevision } from "@/db/schema";
import { placementRevision } from "@/server/ha/placementGuard";

const limit = 500;

/** Find uses the next task and the same manual titles shown in the overview.
 * Never load the guides, page text or work history for a whole house. */
export function careDirectory(db: Db, modelId: string, fingerprint: string, accountId: string) {
  const scope = { accountId, modelId, fingerprint };
  const work = db.select({
    unit: maintenanceOccurrence.assetId,
    count: sql<number>`count(*)`.as("job_count"),
    due: sql<string>`min(${maintenanceOccurrence.dueDate})`.as("first_due"),
  }).from(maintenanceOccurrence).where(inArray(maintenanceOccurrence.status, ["due", "pending"]))
    .groupBy(maintenanceOccurrence.assetId).as("open_work");
  const files = db.select({
    unit: attachmentLink.entityId,
    count: sql<number>`count(*)`.as("file_count"),
  }).from(attachmentLink)
    .where(and(eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.role, "manual")))
    .groupBy(attachmentLink.entityId).as("manuals");
  const rows = db.select({
    marker: assetPlacement, jobs: work.count, due: work.due,
    task: sql<string | null>`(SELECT substr(title,1,150) FROM maintenance_occurrence
      WHERE asset_id=${asset.id} AND status IN ('pending','due') ORDER BY due_date,id LIMIT 1)`,
    manuals: files.count,
    titles: sql<string>`(SELECT json_group_array(title) FROM (
      SELECT substr(coalesce(nullif(trim(a.caption), ''), a.original_filename), 1, 150) title
      FROM ${attachmentLink} l JOIN ${attachment} a ON a.id=l.attachment_id
      WHERE l.entity_kind='asset' AND l.entity_id=${asset.id} AND l.role='manual'
      ORDER BY l.seq, a.original_filename, a.id LIMIT 24))`,
  }).from(assetPlacement)
    .innerJoin(asset, eq(asset.id, assetPlacement.assetId))
    .innerJoin(modelRevision, eq(modelRevision.id, assetPlacement.modelRevisionId))
    .leftJoin(work, eq(work.unit, asset.id)).leftJoin(files, eq(files.unit, asset.id))
    .where(and(eq(modelRevision.modelId, modelId), eq(modelRevision.status, "current"),
      eq(modelRevision.contentHash, fingerprint), eq(asset.status, "installed"), eq(asset.isVirtual, false),
      isNull(asset.replacedByAssetId), eq(assetPlacement.needsReconciliation, false),
      isNotNull(assetPlacement.posX), isNotNull(assetPlacement.posY), isNotNull(assetPlacement.posZ),
      or(isNotNull(work.unit), isNotNull(files.unit))))
    .orderBy(desc(isNotNull(work.unit)), asc(work.due), asc(asset.name), asc(asset.id), asc(assetPlacement.placementKind))
    .limit(limit + 1).all();
  // Reserve space for the envelope under the client's 1 MiB transport cap.
  let remaining = 960 * 1024;
  const items = [];
  for (const row of rows.slice(0, limit)) {
    const item = {
      placementId: row.marker.id, equipmentId: row.marker.assetId,
      placementRevision: placementRevision(accountId, fingerprint, row.marker),
      tasks: row.jobs ?? 0, date: row.due, task: row.task,
      manuals: row.manuals ?? 0, titles: JSON.parse(row.titles) as string[],
    };
    remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (remaining < 0) break;
    items.push(item);
  }
  return { ...scope, more: rows.length > items.length, items };
}
