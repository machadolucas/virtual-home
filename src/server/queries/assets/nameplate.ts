import "server-only";
import { and, asc, eq, like } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, attachment, attachmentLink } from "@/db/schema";

/** Only an explicitly filed photo may identify equipment. A replaced link must be reviewed again. */
function nameplateUnits(db: Db, fileId: string, exact?: { linkId: string; assetId: string }) {
  return db.select({
    id: asset.id, linkId: attachmentLink.id, name: asset.name, status: asset.status,
    modelName: asset.modelName, serialNumber: asset.serialNumber, updatedAtMs: asset.updatedAtMs,
  }).from(attachmentLink)
    .innerJoin(attachment, eq(attachmentLink.attachmentId, attachment.id))
    .innerJoin(asset, eq(attachmentLink.entityId, asset.id))
    .where(and(
      eq(attachment.id, fileId), like(attachment.mime, "image/%"),
      eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.role, "nameplate"),
      exact && eq(attachmentLink.id, exact.linkId), exact && eq(asset.id, exact.assetId),
    ));
}

export function readNameplateUnit(db: Db, input: { fileId: string; linkId: string; assetId: string }) {
  return nameplateUnits(db, input.fileId, input).get() ?? null;
}

export function readNameplateUnits(db: Db, fileId: string) {
  return nameplateUnits(db, fileId).orderBy(asc(asset.name), asc(asset.id)).all();
}
