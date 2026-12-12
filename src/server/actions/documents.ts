"use server";
import { createHash } from "node:crypto";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb, readTx, writeTx } from "@/db/client";
import { attachment, attachmentLink, idempotencyKey, serviceDocument, SERVICE_RECORD_RECEIPT_PREFIX } from "@/db/schema";
import { HttpError } from "@/server/api/handler";
import { readSourceSchedules } from "@/server/queries/maintenance/sourceSchedules";
import { currentInstructionsUsingFile } from "@/server/queries/maintenance/procedures";
import { readManualIndex } from "@/server/documents/manualIndex";
import { manualFileHints } from "@/server/documents/manualSharing";
import { equipmentModels } from "@/server/queries/assets/haProduct";
import { equipmentWithFiledDocuments } from "@/server/queries/assets/fileInstructions";
import { ASSET_DOCUMENT_ROLES } from "@/features/assets/labels";
import { documentText } from "@/db/schema/documentText";
import { action, freshAction } from "@/server/api/action";
import { changeHouseFiling, checkServiceSelection, documentEquipmentTargets, houseFilingInput, serviceSelection } from "@/server/documents/service";
import { equipmentFileTypeInput, changeEquipmentFileType, documentMetadataInput, documentLinkInput, serviceDocumentInput, updateDocumentMetadata, linkDocument, saveServiceDocument,detachDocumentRecord,removeServiceDocumentRecord } from "@/server/documents/service";
import { serviceRecordsUsingFile, visitPaperwork } from "@/server/queries/documents";

export const readFileRecords = action(z.strictObject({
  fileId: z.string().min(1).max(64), expectedAccountId: z.string().min(1).max(64), includeServiceRecords: z.boolean(),
}),
  (input, session) => {
    if (input.expectedAccountId !== session.user.id) throw new HttpError(403, "filing_account_changed");
    return readTx(getDb().db, db => ({
      schedules: readSourceSchedules(db, { fileId: input.fileId }),
      instructions: currentInstructionsUsingFile(db, input.fileId),
      serviceRecords: input.includeServiceRecords ? serviceRecordsUsingFile(db, input.fileId) : [],
    }));
  });

export const readManualMaintenance = action(z.strictObject({
  fileId: z.string().min(1).max(64), expectedAccountId: z.string().min(1).max(64),
}), (input, session) => {
  if (input.expectedAccountId !== session.user.id) throw new HttpError(403, "filing_account_changed");
  return readManualIndex(getDb().db, input.fileId);
});

export const editDocument = action(documentMetadataInput, (input, session) => {
  const { db } = getDb();
  const result = writeTx(db, tx => updateDocumentMetadata(tx, session.user.id, input));
  for (const unit of equipmentWithFiledDocuments(db, [input.id])) revalidatePath(`/equipment/${unit.id}`);
  revalidatePath("/documents", "layout"); revalidatePath(`/documents/${input.id}`); return result;
});
export const fileHouseDocument = action(houseFilingInput.extend({ expectedAccountId: z.string().min(1).optional() }), (input, session) => {
  if (input.expectedAccountId !== undefined && input.expectedAccountId !== session.user.id) throw new HttpError(403, "filing_account_changed");
  const file = writeTx(getDb().db, db => changeHouseFiling(db, session.user.id, input));
  revalidatePath("/documents", "layout");
  return { type: file.houseDocumentType, updatedAtMs: file.updatedAtMs };
});
export const attachDocument = action(documentLinkInput, (input, session) => {
  const result = writeTx(getDb().db, db => linkDocument(db, session.user.id, input));
  revalidatePath("/documents", "layout"); revalidatePath(input.entityKind === "asset" ? `/equipment/${input.entityId}` : `/projects/${input.entityId}`); return result;
});
/** File an existing attachment once; another member may have filed it while this picker was open. */
export const fileEquipmentDocument = action(z.strictObject({
  assetId: z.string().min(1), attachmentId: z.string().min(1),
  role: z.enum(ASSET_DOCUMENT_ROLES), expectedAccountId: z.string().min(1),
  modelReview: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}), (input, session) => {
  if (input.expectedAccountId !== session.user.id) throw new HttpError(403, "filing_account_changed");
  const result = writeTx(getDb().db, tx => {
    const file = tx.select({ id: attachment.id, mime: attachment.mime, kind: attachment.kind, caption: attachment.caption,
      originalFilename: attachment.originalFilename, sha256: attachment.sha256 }).from(attachment)
      .where(eq(attachment.id, input.attachmentId)).get();
    if (!file) throw new HttpError(404, "document_not_found");
    if (file.mime !== "application/pdf" && !file.mime.startsWith("image/")) throw new HttpError(400, "unsupported_equipment_file");
    const links = tx.select({ id: attachmentLink.id, role: attachmentLink.role }).from(attachmentLink)
      .where(and(eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.entityId, input.assetId),
        eq(attachmentLink.attachmentId, input.attachmentId))).all();
    const existing = links.find(link => link.role === input.role);
    if (existing) return { id: existing.id };
    if (links.some(link => link.role !== "close_up")) throw new HttpError(409, "file_already_on_equipment");
    if (input.modelReview) {
      const models = equipmentModels(tx, [input.assetId]);
      const [hint] = manualFileHints(file, models, documentEquipmentTargets(tx, [input.assetId], models));
      const filed = tx.select({ role: attachmentLink.role }).from(attachmentLink)
        .where(and(eq(attachmentLink.attachmentId, file.id), eq(attachmentLink.entityKind, "asset"))).all();
      if (input.role !== "manual" || hint?.review !== input.modelReview || filed.some(link => link.role !== "close_up")) {
        throw new HttpError(409, "manual_hint_changed");
      }
    }
    return linkDocument(tx, session.user.id, {
      attachmentId: input.attachmentId, entityKind: "asset", entityId: input.assetId, role: input.role,
    });
  });
  revalidatePath("/documents", "layout");
  revalidatePath(`/equipment/${input.assetId}`);
  return result;
});

export const setEquipmentFileType = action(equipmentFileTypeInput, (input, session) => {
  const result = writeTx(getDb().db, tx => changeEquipmentFileType(tx, session.user.id, input));
  revalidatePath("/documents", "layout");
  revalidatePath(`/equipment/${input.equipmentId}`);
  return { ...result, role: input.role };
});
const requestIdInput = z.string().min(8).max(200).optional();
const serviceFormInput = serviceDocumentInput.safeExtend({
  selection: serviceSelection.optional(),
  expectedAccountId: z.string().min(1).max(200).optional(),
  requestId: requestIdInput,
  idempotencyKey: requestIdInput,
}).refine(input => !input.requestId || !input.idempotencyKey || input.requestId === input.idempotencyKey)
  // Older forms used idempotencyKey. Only the transaction below owns this operation's receipt.
  .transform(({ requestId, idempotencyKey, expectedAccountId, ...values }) => ({ values, expectedAccountId, requestId: requestId ?? idempotencyKey }));

export const editServiceDocument = action(serviceFormInput, ({ values, requestId, expectedAccountId }, session) => {
  if (expectedAccountId !== undefined && expectedAccountId !== session.user.id) throw new HttpError(403, "filing_account_changed");
  const result = writeTx(getDb().db, tx => {
    const key = requestId && SERVICE_RECORD_RECEIPT_PREFIX + createHash("sha256")
      .update(JSON.stringify([session.user.id, requestId])).digest("hex");
    const payloadHash = key && createHash("sha256").update(JSON.stringify(values)).digest("hex");
    if (key) {
      const row = tx.select({ response: idempotencyKey.responseJson }).from(idempotencyKey)
        .where(eq(idempotencyKey.key, key)).get();
      if (row) {
        const saved = JSON.parse(row.response) as { payloadHash: string; id: string; updatedAtMs: number };
        if (saved.payloadHash !== payloadHash) throw new HttpError(409, "service_record_request_conflict");
        return { id: saved.id, updatedAtMs: saved.updatedAtMs };
      }
    }
    const { selection, ...record } = values;
    checkServiceSelection(tx, record, selection);
    const { id } = saveServiceDocument(tx, session.user.id, record);
    const { updatedAtMs } = tx.select({ updatedAtMs: serviceDocument.updatedAtMs }).from(serviceDocument)
      .where(eq(serviceDocument.id, id)).get()!;
    if (key) tx.insert(idempotencyKey).values({
      key, userId: session.user.id, createdAtMs: Date.now(), responseJson: JSON.stringify({ payloadHash, id, updatedAtMs }),
    }).run();
    return { id, updatedAtMs };
  });
  // Invalidating an intercepted history route here can force a document navigation and
  // discard other parked drafts. Return the current list, including on a replay.
  if (values.expectedVisit) {
    return { ...result, papers: visitPaperwork(getDb().db, values.expectedVisit) };
  }
  revalidatePath("/equipment/[assetId]", "page");
  revalidatePath("/documents", "layout");
  refreshVisitPaperwork();
  return result;
});
export const detachDocument = freshAction(z.object({ linkId: z.string().min(1) }), (input, session) => {
  const { result, unit } = writeTx(getDb().db, db => {
    const unit = db.select({ id: attachmentLink.entityId }).from(attachmentLink)
      .where(and(eq(attachmentLink.id, input.linkId), eq(attachmentLink.entityKind, "asset"))).get();
    return { result: detachDocumentRecord(db, session.user.id, input.linkId), unit };
  });
  revalidatePath("/documents", "layout");
  if (unit) revalidatePath(`/equipment/${unit.id}`);
  return result;
});
function refreshVisitPaperwork() {
  revalidatePath("/providers/[id]", "page");
  revalidatePath("/tasks/[id]", "page");
  revalidatePath("/history/completions/[id]", "page");
}

export const removeServiceDocument = freshAction(z.object({ id: z.string().min(1) }), (input, session) => {
  const result = writeTx(getDb().db, db => removeServiceDocumentRecord(db, session.user.id, input.id));
  revalidatePath("/documents", "layout");
  revalidatePath("/equipment/[assetId]", "page");
  refreshVisitPaperwork();
  return result;
});
export const retryDocumentText = action(z.object({ id: z.string().min(1) }), input => {
  writeTx(getDb().db, db => db.delete(documentText).where(eq(documentText.attachmentId, input.id)).run()); revalidatePath(`/documents/${input.id}`); return { id: input.id };
});
