import "server-only";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { asset } from "@/db/schema/assets";
import { attachmentLink } from "@/db/schema/attachments";
import { ASSET_DOCUMENT_ROLES } from "@/features/assets/labels";
import { procedure, procedureReference, procedureVersion } from "@/db/schema/procedures";

export interface PublishedVersion { id: string; version: number; linkedEquipmentIds?: string[] }

/** Suggestions are current equipment filings on files cited by this exact version. They carry no authorship. */
export function readLinkedEquipmentByVersion(db: Db, versions: "current" | readonly string[]) {
  const links = db.selectDistinct({ versionId: procedureVersion.id, equipmentId: asset.id })
    .from(procedureVersion)
    .innerJoin(procedure, eq(procedure.id, procedureVersion.procedureId))
    .innerJoin(procedureReference, eq(procedureReference.versionId, procedureVersion.id))
    .innerJoin(attachmentLink, eq(attachmentLink.attachmentId, procedureReference.attachmentId))
    .innerJoin(asset, eq(asset.id, attachmentLink.entityId))
    .where(and(
      isNull(procedure.sourceAssetId), isNull(procedure.archivedAtMs),
      versions === "current"
        ? and(eq(procedureVersion.status, "published"), eq(procedure.currentVersionId, procedureVersion.id))
        : and(inArray(procedureVersion.status, ["published", "superseded"]), inArray(procedureVersion.id, versions)),
      eq(attachmentLink.entityKind, "asset"), eq(asset.status, "installed"), isNull(asset.replacedByAssetId),
      or(isNull(attachmentLink.role), inArray(attachmentLink.role, ASSET_DOCUMENT_ROLES)),
    ))
    .orderBy(asc(procedureVersion.id), asc(asset.id)).all();
  const byVersion = new Map<string, string[]>();
  for (const { versionId, equipmentId } of links) {
    const ids = byVersion.get(versionId);
    if (ids) ids.push(equipmentId);
    else byVersion.set(versionId, [equipmentId]);
  }
  return byVersion;
}

export function publishedVersion(id: string, version: number, links?: ReadonlyMap<string, string[]>): PublishedVersion {
  const linkedEquipmentIds = links?.get(id);
  return linkedEquipmentIds ? { id, version, linkedEquipmentIds } : { id, version };
}

export interface ProcedureStart {
  procedureId: string;
  title: string;
  sourceEquipment: { id: string; name: string } | null;
  opened: PublishedVersion;
  current: PublishedVersion | null;
}

/** Resolve the instructions the reader opened and the version that could start new work today. */
export function readProcedureStart(db: Db, versionId: string, purpose: "choose" | "save" = "choose"): ProcedureStart | null {
  const active = alias(procedureVersion, "current_instructions");
  const row = db.select({
    procedureId: procedure.id, title: procedure.title, archived: procedure.archivedAtMs,
    sourceEquipment: { id: asset.id, name: asset.name },
    version: procedureVersion.version, currentId: active.id, currentVersion: active.version,
  }).from(procedureVersion)
    .innerJoin(procedure, eq(procedure.id, procedureVersion.procedureId))
    .leftJoin(asset, eq(asset.id, procedure.sourceAssetId))
    .leftJoin(active, and(eq(active.id, procedure.currentVersionId), eq(active.procedureId, procedure.id), eq(active.status, "published")))
    .where(and(eq(procedureVersion.id, versionId), inArray(procedureVersion.status, ["published", "superseded"]))).get();
  if (!row) return null;
  const currentId = row.archived === null ? row.currentId : null;
  // A routine save only validates the opened version. Reload its suggestions when a change needs review.
  const reviewingNewVersion = currentId !== versionId;
  const linked = currentId && !row.sourceEquipment && (purpose === "choose" || reviewingNewVersion)
    ? readLinkedEquipmentByVersion(db, purpose === "choose" && reviewingNewVersion ? [versionId, currentId] : [currentId])
    : undefined;
  return {
    procedureId: row.procedureId, title: row.title, sourceEquipment: row.sourceEquipment,
    opened: publishedVersion(versionId, row.version, linked),
    current: currentId !== null && row.currentVersion !== null
      ? publishedVersion(currentId, row.currentVersion, linked) : null,
  };
}
