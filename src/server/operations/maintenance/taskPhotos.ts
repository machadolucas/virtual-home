import "server-only";
import { and, eq, ne } from "drizzle-orm";
import type { Db } from "@/db/client";
import { attachment, attachmentLink } from "@/db/schema/attachments";
import { maintenanceOccurrence, occurrenceProgressItem } from "@/db/schema/maintenance";
import { procedureChecklistItem } from "@/db/schema/procedures";
import { HttpError } from "@/server/api/handler";

/** Display and validate evidence through the same occurrence-scoped attachment relationship. */
export function readTaskPhoto(db: Db, occurrenceId: string, id: string) {
  const row = db.select({
    attachmentId: attachment.id, linkId: attachmentLink.id, mime: attachment.mime, hasWebCopy: attachment.hasWebCopy, caption: attachment.caption,
    originalFilename: attachment.originalFilename, width: attachment.width, height: attachment.height,
  }).from(attachment)
    .innerJoin(attachmentLink, eq(attachment.id, attachmentLink.attachmentId)).where(and(
      eq(attachment.id, id), eq(attachmentLink.entityKind, "occurrence"), eq(attachmentLink.entityId, occurrenceId),
    )).get();
  return row?.mime.startsWith("image/") ? { ...row, scope: "occurrence" as const } : null;
}

/** Used by the task gallery and the file reader. A duplicate link can be detached safely. */
export function assertPhotoCanDetach(tx: Db, row: typeof attachmentLink.$inferSelect) {
  if (row.entityKind !== "occurrence") return;
  const check = tx.select({ name: procedureChecklistItem.text, status: maintenanceOccurrence.status }).from(occurrenceProgressItem)
    .innerJoin(procedureChecklistItem, eq(procedureChecklistItem.id, occurrenceProgressItem.checklistItemId))
    .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, occurrenceProgressItem.occurrenceId))
    .where(and(eq(occurrenceProgressItem.occurrenceId, row.entityId), eq(occurrenceProgressItem.attachmentId, row.attachmentId))).get();
  if (!check) return;
  const duplicate = tx.select({ id: attachmentLink.id }).from(attachmentLink).where(and(ne(attachmentLink.id, row.id),
    eq(attachmentLink.entityKind, "occurrence"), eq(attachmentLink.entityId, row.entityId), eq(attachmentLink.attachmentId, row.attachmentId))).get();
  if (duplicate) return;
  const closed = check.status !== "pending" && check.status !== "due";
  const message = `“${check.name}” uses this photo. ${closed ? "It is part of the closed task’s record." : "Clear or replace the photo on that check first."}`;
  throw new HttpError(409, "photo_used_by_check", message, { check: check.name, closed, message });
}
