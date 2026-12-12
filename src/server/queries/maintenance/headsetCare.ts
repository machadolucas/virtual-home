import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { asset, attachment, attachmentLink, documentText, maintenanceOccurrence, planFileCitation } from "@/db/schema";
import type { ManifestIndex } from "@/house/model/manifestIndex";
import { headsetId } from "@/house/xr/headsetTasksTypes";
import { conflict, notFound } from "@/server/api/handler";
import { hasLocalRecognition } from "@/server/documents/recognition";
import { EXTRACTOR_VERSION, MAX_PDF_PAGES } from "@/server/documents/text";
import { markerStillCurrent } from "@/server/ha/placementGuard";
import { equipmentModels } from "../assets/haProduct";
import { headsetEquipmentByPlacement, headsetMaintenanceOverview, headsetTaskInstructions } from "./headset";
import { loadProgress } from "./task";

const revision = z.string().regex(/^[0-9a-f]{64}$/);
export const careRequest = z.union([
  z.strictObject({ revision }),
  z.strictObject({ revision, task: headsetId }),
  z.strictObject({ revision, manual: headsetId, page: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.int().max(MAX_PDF_PAGES)) }),
]);

// Only an explicit manual filing on the selected unit grants a shortcut. Never
// substitute paperwork from a similar unit, or fetch a PDF or OCR job over the network.
function manualsForUnit(db: Db, unit: string, manual?: string) {
  const canRead = hasLocalRecognition();
  const count = sql<number>`case when json_valid(${documentText.pagesJson})
    then json_array_length(${documentText.pagesJson}) else 0 end`;
  return db.select({
    id: attachment.id, title: sql<string>`coalesce(nullif(trim(${attachment.caption}), ''), ${attachment.originalFilename})`,
    mime: attachment.mime, state: documentText.status, pages: count,
  }).from(attachmentLink)
    .innerJoin(attachment, eq(attachment.id, attachmentLink.attachmentId))
    .leftJoin(documentText, and(eq(documentText.attachmentId, attachment.id),
      eq(documentText.sha256, attachment.sha256), eq(documentText.extractorVersion, EXTRACTOR_VERSION)))
    .where(and(eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.entityId, unit), eq(attachmentLink.role, "manual"),
      manual ? eq(attachment.id, manual) : undefined))
    .orderBy(asc(attachmentLink.seq), asc(attachment.originalFilename), asc(attachment.id)).limit(25).all()
    .map(({ id, title, mime, state, pages }) => {
      const status = mime.startsWith("image/") ? "image" : mime !== "application/pdf" || state === "encrypted" ? "failed" : state ?? "pending";
      const available = status === "image" ? 1
        : status === "ready" || status === "truncated" || status === "scan" ? Math.min(MAX_PDF_PAGES, pages) : 0;
      return { id, title, status, pages: available, canRecognize: canRead && available > 0,
        partial: status === "truncated" || pages > MAX_PDF_PAGES };
    });
}

function manualPage(db: Db, unit: string, id: string, page: number) {
  const file = manualsForUnit(db, unit, id)[0];
  if (!file || page > file.pages) throw notFound("unknown_manual_page");
  if (file.status === "image") return { ...file, page, text: "" };
  // Select a single page from the same snapshot as the membership and extractor checks.
  const path = `$[${page - 1}]`;
  const row = db.select({
    n: sql<number>`json_extract(${documentText.pagesJson}, ${path + ".page"})`,
    text: sql<string>`json_extract(${documentText.pagesJson}, ${path + ".text"})`,
  }).from(documentText).where(eq(documentText.attachmentId, id)).get();
  if (row?.n !== page || typeof row.text !== "string") throw notFound("unknown_manual_page");
  return { ...file, page, text: row.text, canRecognize: file.canRecognize && !row.text.trim() };
}

function taskForUnit(db: Db, unit: string, id: string) {
  const { procedure, ...task } = headsetTaskInstructions(db, unit, id);
  const links = new Set(db.select({ id: attachmentLink.attachmentId }).from(attachmentLink)
    .where(and(eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.entityId, unit),
      eq(attachmentLink.role, "manual"))).all().map(row => row.id));
  const citation = db.select({ fileId: planFileCitation.attachmentId, page: planFileCitation.page })
    .from(planFileCitation).innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.planId, planFileCitation.planId))
    .where(and(eq(maintenanceOccurrence.id, id), eq(maintenanceOccurrence.assetId, unit))).get();
  const records = loadProgress(db, id);
  const checks = new Map([
    ...(procedure?.looseChecklist ?? []),
    ...(procedure?.steps.flatMap(step => step.checklist) ?? []),
  ].map(item => [item.id, item.requiresValue]));
  const progress = records.map(({ itemKind, stepId, checklistItemId, state, valueNumber, valueText, attachmentId }) => {
    const kind = checklistItemId && checks.get(checklistItemId);
    // A desktop member can tick a reading before entering its value. Keep
    // incomplete evidence visible without sending the measurement or photo.
    const missing = (kind === "number" && valueNumber === null) || (kind === "text" && !valueText?.trim()) ||
      (kind === "photo" && !attachmentId);
    return { itemKind, stepId, checklistItemId, state: state === "done" && missing ? "in_progress" : state };
  });
  // A re-tick, a reading or a photo on another screen also supersedes this guide.
  // Never send the values, author IDs or evidence file IDs to the headset.
  const stamps = records.map(row => [row.id, row.changedAtMs, row.state] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const progressRevision = createHash("sha256").update(JSON.stringify([
    unit, id, procedure?.versionId, task.requiresProfessional, stamps,
  ])).digest("hex");
  return {
    ...task, progress, progressRevision, source: citation && links.has(citation.fileId) ? citation : null,
    procedure: procedure && {
      procedureTitle: procedure.procedureTitle, version: procedure.version, summary: procedure.summary,
      prerequisites: procedure.prerequisites, safetyNotes: procedure.safetyNotes, steps: procedure.steps,
      looseChecklist: procedure.looseChecklist, tools: procedure.tools,
      equipmentNotes: procedure.equipmentNotes.filter(row => !row.assetId || row.assetId === unit).map(({ note }) => ({ note })),
      references: procedure.references.map(({ label, pageFrom, pageTo, manualName, attachmentId }) => ({
        label, pageFrom, pageTo, manualName, attachmentId: attachmentId && links.has(attachmentId) ? attachmentId : null,
      })),
    },
  };
}

/** Run in a single read transaction. The placement token binds the current
 * account, model, physical marker and equipment. Recheck it even for page turns. */
export function equipmentCareForHeadset(db: Db, index: ManifestIndex, fingerprint: string, accountId: string,
  placementId: string, input: z.output<typeof careRequest>) {
  const { assetId } = headsetEquipmentByPlacement(db, index, placementId);
  if (!assetId || !markerStillCurrent(db, accountId, assetId, { id: placementId, revision: input.revision, fingerprint })) {
    throw conflict("placement_changed");
  }
  const scope = { accountId, modelId: index.modelId, fingerprint, equipmentId: assetId, placementId, placementRevision: input.revision };
  if ("manual" in input) return { ...scope, manual: manualPage(db, assetId, input.manual, input.page) };
  if ("task" in input) return { ...scope, task: taskForUnit(db, assetId, input.task) };

  const model = equipmentModels(db, [assetId]).get(assetId);
  const { productCode } = db.select({ productCode: asset.productCode }).from(asset).where(eq(asset.id, assetId)).get()!;
  const product = { manufacturer: model?.manufacturer ?? null, modelName: model?.modelName ?? null,
    modelCode: model?.modelCode ?? null, productCode };
  const { tasks, lastWork, parts, more } = headsetMaintenanceOverview(db, index, placementId);
  const manuals = manualsForUnit(db, assetId);
  return { ...scope, overview: { tasks, lastWork, parts, product, manuals: manuals.slice(0, 24), more: !!more || manuals.length > 24 } };
}
