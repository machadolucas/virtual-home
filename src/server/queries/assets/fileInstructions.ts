import "server-only";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { attachment, attachmentLink } from "@/db/schema/attachments";
import { procedure, procedureReference, procedureVersion } from "@/db/schema/procedures";
import { ASSET_DOCUMENT_ROLES } from "@/features/assets/labels";

const equipmentFiling = and(eq(attachmentLink.entityKind, "asset"),
  or(isNull(attachmentLink.role), inArray(attachmentLink.role, ASSET_DOCUMENT_ROLES)));

export function equipmentWithFiledDocuments(db: Db, fileIds: readonly string[]) {
  if (!fileIds.length) return [];
  return db.selectDistinct({ id: attachmentLink.entityId }).from(attachmentLink)
    .where(and(equipmentFiling, inArray(attachmentLink.attachmentId, fileIds))).all();
}

/** A filed reference suggests reading; only sourceAssetId establishes authorship on a unit. */
export function instructionsFromEquipmentFiles(db: Db, equipmentId: string) {
  const fileName = sql<string>`coalesce(nullif(trim(${attachment.caption}), ''), ${attachment.originalFilename})`;
  const rows = db.selectDistinct({
    id: procedure.id, title: procedure.title, fileId: attachment.id, fileName,
    pageFrom: procedureReference.pageFrom, pageTo: procedureReference.pageTo,
  }).from(attachmentLink)
    .innerJoin(attachment, eq(attachment.id, attachmentLink.attachmentId))
    .innerJoin(procedureReference, eq(procedureReference.attachmentId, attachment.id))
    .innerJoin(procedureVersion, eq(procedureVersion.id, procedureReference.versionId))
    .innerJoin(procedure, and(eq(procedure.id, procedureVersion.procedureId), eq(procedure.currentVersionId, procedureVersion.id)))
    .where(and(equipmentFiling, eq(attachmentLink.entityId, equipmentId),
      isNull(procedure.sourceAssetId), isNull(procedure.archivedAtMs), eq(procedureVersion.status, "published")))
    .orderBy(asc(procedure.title), asc(procedure.id), asc(fileName), asc(attachment.id),
      asc(isNull(procedureReference.pageFrom)), asc(procedureReference.pageFrom), asc(procedureReference.pageTo)).all();
  const instructions = new Map<string, (typeof rows)[number] & { additionalReferences: number }>();
  for (const row of rows) {
    const listed = instructions.get(row.id);
    if (listed) listed.additionalReferences++;
    else instructions.set(row.id, { ...row, additionalReferences: 0 });
  }
  return [...instructions.values()];
}
