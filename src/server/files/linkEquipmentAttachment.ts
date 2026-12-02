import "server-only";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { newId } from "@/db/ids";
import { asset, attachment, attachmentLink } from "@/db/schema";
import { NotFoundError } from "@/domain/errors";
import { writeAudit } from "@/domain/inventory";
import type { AssetAttachmentRole } from "@/features/assets/labels";
import { userContext } from "@/server/queries/settings/household";

/** Caller holds writeTx. Refiling the same bytes with the same role keeps the original link. */
export function linkEquipmentAttachment(tx: Db, session: { user: { id: string } }, input: {
  assetId: string; attachmentId: string; role: AssetAttachmentRole; caption?: string | null;
}): string {
  const ctx = userContext(session, tx);

  const assetRow = tx.select({ id: asset.id }).from(asset).where(eq(asset.id, input.assetId)).get();
  if (!assetRow) throw new NotFoundError("asset", input.assetId);

  const file = tx
    .select({ id: attachment.id, kind: attachment.kind })
    .from(attachment)
    .where(eq(attachment.id, input.attachmentId))
    .get();
  if (!file) throw new NotFoundError("attachment", input.attachmentId);

  if (input.caption !== undefined) {
    tx.update(attachment)
      .set({ caption: input.caption })
      .where(eq(attachment.id, input.attachmentId))
      .run();
  }

  // `ux_attachment_link` cannot dedupe rows whose `role` is NULL, but every asset link here
  // carries a role, so the same (attachment, asset, role) triple is the natural same-file
  // check — re-posting the same upload with the same role is a no-op, not a duplicate row.
  const existing = tx
    .select({ id: attachmentLink.id })
    .from(attachmentLink)
    .where(
      and(
        eq(attachmentLink.attachmentId, input.attachmentId),
        eq(attachmentLink.entityKind, "asset"),
        eq(attachmentLink.entityId, input.assetId),
        eq(attachmentLink.role, input.role),
      ),
    )
    .get();
  if (existing) return existing.id;

  const next = tx
    .select({ maxSeq: sql<number>`COALESCE(MAX(${attachmentLink.seq}), -1)` })
    .from(attachmentLink)
    .where(
      and(
        eq(attachmentLink.entityKind, "asset"),
        eq(attachmentLink.entityId, input.assetId),
      ),
    )
    .get();

  const rowId = newId();
  tx.insert(attachmentLink)
    .values({
      id: rowId,
      attachmentId: input.attachmentId,
      entityKind: "asset",
      entityId: input.assetId,
      role: input.role,
      seq: (next?.maxSeq ?? -1) + 1,
    })
    .run();

  writeAudit(tx, ctx, {
    entityTable: "attachment_link",
    entityId: rowId,
    action: "created",
    summary: `Attached ${file.kind} (${input.role}) to equipment ${input.assetId}`,
  });
  return rowId;
}
