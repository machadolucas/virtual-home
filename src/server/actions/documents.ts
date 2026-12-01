"use server";
import { createHash } from "node:crypto";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb, writeTx } from "@/db/client";
import { idempotencyKey, serviceDocument, SERVICE_RECORD_RECEIPT_PREFIX } from "@/db/schema";
import { HttpError } from "@/server/api/handler";
import { documentText } from "@/db/schema/documentText";
import { action, freshAction } from "@/server/api/action";
import { equipmentFileTypeInput, changeEquipmentFileType, documentMetadataInput, documentLinkInput, serviceDocumentInput, updateDocumentMetadata, linkDocument, saveServiceDocument,detachDocumentRecord,removeServiceDocumentRecord } from "@/server/documents/service";
export const editDocument = action(documentMetadataInput, (input, session) => {
  const result = writeTx(getDb().db, db => updateDocumentMetadata(db, session.user.id, input));
  revalidatePath("/documents", "layout"); revalidatePath(`/documents/${input.id}`); return result;
});
export const attachDocument = action(documentLinkInput, (input, session) => {
  const result = writeTx(getDb().db, db => linkDocument(db, session.user.id, input));
  revalidatePath("/documents", "layout"); revalidatePath(input.entityKind === "asset" ? `/equipment/${input.entityId}` : `/projects/${input.entityId}`); return result;
});
export const setEquipmentFileType = action(equipmentFileTypeInput, (input, session) => {
  const result = writeTx(getDb().db, tx => changeEquipmentFileType(tx, session.user.id, input));
  revalidatePath("/documents", "layout");
  revalidatePath(`/equipment/${input.equipmentId}`);
  return { ...result, role: input.role };
});
const requestIdInput = z.string().min(8).max(200).optional();
const serviceFormInput = serviceDocumentInput.safeExtend({
  requestId: requestIdInput,
  idempotencyKey: requestIdInput,
}).refine(input => !input.requestId || !input.idempotencyKey || input.requestId === input.idempotencyKey)
  // Older forms used idempotencyKey. Only the transaction below owns this operation's receipt.
  .transform(({ requestId, idempotencyKey, ...values }) => ({ values, requestId: requestId ?? idempotencyKey }));

export const editServiceDocument = action(serviceFormInput, ({ values, requestId }, session) => {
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
    const { id } = saveServiceDocument(tx, session.user.id, values);
    const { updatedAtMs } = tx.select({ updatedAtMs: serviceDocument.updatedAtMs }).from(serviceDocument)
      .where(eq(serviceDocument.id, id)).get()!;
    if (key) tx.insert(idempotencyKey).values({
      key, userId: session.user.id, createdAtMs: Date.now(), responseJson: JSON.stringify({ payloadHash, id, updatedAtMs }),
    }).run();
    return { id, updatedAtMs };
  });
  revalidatePath("/equipment/[assetId]", "page");
  revalidatePath("/documents", "layout");
  if (values.providerId) revalidatePath(`/providers/${values.providerId}`);
  return result;
});
export const detachDocument = freshAction(z.object({ linkId: z.string().min(1) }), (input, session) => {
  const result=writeTx(getDb().db, db => detachDocumentRecord(db,session.user.id,input.linkId)); revalidatePath("/documents", "layout"); return result;
});
export const removeServiceDocument = freshAction(z.object({ id: z.string().min(1) }), (input, session) => {
  const result = writeTx(getDb().db, db => removeServiceDocumentRecord(db, session.user.id, input.id));
  revalidatePath("/documents", "layout");
  revalidatePath("/equipment/[assetId]", "page");
  return result;
});
export const retryDocumentText = action(z.object({ id: z.string().min(1) }), input => {
  writeTx(getDb().db, db => db.delete(documentText).where(eq(documentText.attachmentId, input.id)).run()); revalidatePath(`/documents/${input.id}`); return { id: input.id };
});
