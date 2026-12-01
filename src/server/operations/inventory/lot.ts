import "server-only";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { newId } from "@/db/ids";
import { partLot, storagePlace } from "@/db/schema";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { getPart, writeAudit, type DomainContext } from "@/domain/inventory";
import type { UpsertLotInput } from "@/server/actions/inventory/schemas";

/** The caller owns the transaction, including any receipt for this lot. */
export function saveLot(tx: Db, ctx: DomainContext, input: UpsertLotInput): string {
  const partRow = getPart(tx, input.partId);
  if (!partRow.tracksLots) {
    throw new ValidationError(
      "part_does_not_track_lots",
      "turn on lot tracking for this part before adding a lot",
      { partId: partRow.id },
    );
  }
  if (partRow.trackingMode === "estimated" && (input.initialQtyMilli ?? 0) <= 0) {
    throw new ValidationError(
      "lot_initial_qty_missing",
      "an estimated part needs the container's full size, or a percentage means nothing",
    );
  }
  const sameLabel = tx.select({ id: partLot.id, label: partLot.label }).from(partLot)
    .where(and(eq(partLot.partId, input.partId), eq(partLot.label, input.label))).get();
  if (sameLabel && sameLabel.id !== input.lotId) {
    throw new ConflictError("lot_label_in_use", "A lot already uses this label.", sameLabel);
  }
  if (input.storagePlaceId && !tx.select({ id: storagePlace.id }).from(storagePlace).where(eq(storagePlace.id, input.storagePlaceId)).get()) {
    throw new NotFoundError("storage_place", input.storagePlaceId);
  }
  const at = ctx.clock.now();
  const values = {
    partId: input.partId,
    label: input.label,
    storagePlaceId: input.storagePlaceId ?? null,
    purchasedOn: input.purchasedOn ?? null,
    expiresOn: input.expiresOn ?? null,
    openedOn: input.openedOn ?? null,
    initialQtyMilli: input.initialQtyMilli ?? null,
    isOpen: input.isOpen,
    notes: input.notes ?? null,
    updatedAtMs: at,
    updatedBy: ctx.actorUserId,
  };
  let id = input.lotId ?? null;
  if (id === null) {
    id = newId();
    tx.insert(partLot)
      .values({ id, ...values, createdAtMs: at, createdBy: ctx.actorUserId })
      .run();
  } else {
    const result = tx.update(partLot).set(values)
      .where(and(eq(partLot.id, id), eq(partLot.partId, input.partId))).run();
    if (result.changes === 0) throw new NotFoundError("lot", id);
  }
  writeAudit(tx, ctx, {
    entityTable: "part_lot",
    entityId: id,
    action: input.lotId == null ? "created" : "updated",
    summary: `lot ${input.label}`,
  });
  return id;
}
