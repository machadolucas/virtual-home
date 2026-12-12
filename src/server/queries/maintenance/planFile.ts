import "server-only";
import { and, asc, countDistinct, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset } from "@/db/schema/assets";
import { attachment, attachmentLink } from "@/db/schema/attachments";
import { documentText } from "@/db/schema/documentText";
import { planFileCitation } from "@/db/schema/maintenance";
import { procedure, procedureReference, procedureStep, procedureVersion } from "@/db/schema/procedures";
import { ASSET_DOCUMENT_ROLES } from "@/features/assets/labels";
import { EXTRACTOR_VERSION } from "@/server/documents/text";

export interface PlanFileCitation {
  fileId: string;
  name: string;
  page: number | null;
}

export interface ScheduleFileStart extends PlanFileCitation {
  linkedEquipmentIds: string[];
  instructions: PageInstructions[];
}

export interface PageInstructions {
  procedureId: string;
  title: string;
  id: string;
  version: number;
  sourceAssetId: string | null;
  steps: number;
}

const fileFields = {
  fileId: attachment.id,
  name: sql<string>`coalesce(nullif(trim(${attachment.caption}), ''), ${attachment.originalFilename})`,
};

type ResolvedScheduleFile = { citation: PlanFileCitation } | { error: "plan_file_unavailable" | "plan_file_page_unavailable" };

/** Check the attachment itself. A service record can point at a file but cannot stand in for it. */
export function resolveScheduleFile(db: Db, fileId: string, page: number | null): ResolvedScheduleFile {
  const file = db.select({ ...fileFields, mime: attachment.mime, sha256: attachment.sha256 })
    .from(attachment).where(eq(attachment.id, fileId)).get();
  if (!file || (file.mime !== "application/pdf" && !file.mime.startsWith("image/"))) {
    return { error: "plan_file_unavailable" };
  }
  if (page !== null) {
    if (file.mime !== "application/pdf" || !Number.isInteger(page) || page < 1 || page > 10_000) {
      return { error: "plan_file_page_unavailable" };
    }
    // A freshly uploaded/partial index cannot bound the reader's displayed page. Never open a PDF in a write transaction.
    const indexed = db.select({ count: sql<number>`json_array_length(${documentText.pagesJson})` })
      .from(documentText).where(and(eq(documentText.attachmentId, fileId), eq(documentText.sha256, file.sha256),
        eq(documentText.extractorVersion, EXTRACTOR_VERSION), inArray(documentText.status, ["ready", "scan"]))).get();
    if (indexed && page > indexed.count) return { error: "plan_file_page_unavailable" };
  }
  return { citation: { fileId: file.fileId, name: file.name, page } };
}

/** Use the same exact, distinct, installed units when opening a draft and when saving it. */
export function linkedFileEquipmentIds(db: Db, fileId: string): string[] {
  const links = db.selectDistinct({ id: asset.id }).from(attachmentLink)
    .innerJoin(asset, eq(asset.id, attachmentLink.entityId))
    .where(and(eq(attachmentLink.attachmentId, fileId), eq(attachmentLink.entityKind, "asset"),
      eq(asset.status, "installed"), isNull(asset.replacedByAssetId), or(isNull(attachmentLink.role), inArray(attachmentLink.role, ASSET_DOCUMENT_ROLES))))
    .orderBy(asc(asset.id)).all();
  return links.map(link => link.id);
}

/** Only explicit page citations qualify. A shared file or a file-wide reference is insufficient. */
export function readPageInstructions(db: Db, fileId: string, page: number | null, procedureId?: string): PageInstructions[] {
  if (page === null) return [];
  const ref = procedureReference;
  return db.select({
    procedureId: procedure.id, title: procedure.title, sourceAssetId: procedure.sourceAssetId,
    id: procedureVersion.id, version: procedureVersion.version, steps: countDistinct(procedureStep.id),
  }).from(ref)
    .innerJoin(procedureVersion, eq(procedureVersion.id, ref.versionId))
    .innerJoin(procedure, and(eq(procedure.id, procedureVersion.procedureId), eq(procedure.currentVersionId, procedureVersion.id)))
    .innerJoin(procedureStep, eq(procedureStep.versionId, procedureVersion.id))
    .where(and(
      eq(ref.attachmentId, fileId), lte(ref.pageFrom, page),
      or(eq(ref.pageFrom, page), gte(ref.pageTo, page)),
      isNull(procedure.archivedAtMs), eq(procedureVersion.status, "published"),
      procedureId ? eq(procedure.id, procedureId) : undefined,
    ))
    .groupBy(procedureVersion.id)
    .orderBy(asc(procedure.title), asc(procedure.id)).all();
}

export function readScheduleFileStart(db: Db, fileId: string, page: number | null): ScheduleFileStart | null {
  const source = resolveScheduleFile(db, fileId, page);
  if ("error" in source) return null;
  return { ...source.citation, linkedEquipmentIds: linkedFileEquipmentIds(db, fileId),
    instructions: readPageInstructions(db, fileId, page) };
}

/** The saved page remains visible if a later index discovers it exceeds the actual file. */
export function readPlanFileCitation(db: Db, planId: string | null): PlanFileCitation | null {
  if (!planId) return null;
  return db.select({ ...fileFields, page: planFileCitation.page }).from(planFileCitation)
    .innerJoin(attachment, eq(attachment.id, planFileCitation.attachmentId))
    .where(eq(planFileCitation.planId, planId)).get() ?? null;
}
