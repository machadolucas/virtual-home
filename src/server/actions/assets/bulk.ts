"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb, writeTx } from "@/db/client";
import { asset, idempotencyKey, location } from "@/db/schema";
import { retireEquipmentLinks } from "@/domain/assets";
import { writeAudit } from "@/domain/inventory";
import { localDateOf } from "@/domain/time";
import { action, EQUIPMENT_CATEGORY_RECEIPT_PREFIX, freshAction } from "@/server/api/action";
import { conflict, HttpError } from "@/server/api/handler";
import { equipmentDirectoryLocationId, equipmentHouseMarkers } from "@/server/queries/equipmentHouse";
import { categoryReviewFields, categoryReviewDetails } from "@/server/queries/assets/categoryReview";
import { equipmentPlaceParent } from "@/server/queries/assets/equipmentChoices";
import { reportedProducts } from "@/server/queries/assets/haProduct";
import { userContext } from "@/server/queries/settings/household";
import { bulkCategorizeAssetsInput, bulkRemoveAssetsInput } from "./schemas";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Recheck the entire review under the write lock, even the rows already in the target category. */
export const bulkCategorizeEquipment = action(bulkCategorizeAssetsInput, (input, session) => {
  const userId = session.user.id;
  if (input.expectedAccountId !== userId) throw new HttpError(403, "equipment_account_changed");
  const key = EQUIPMENT_CATEGORY_RECEIPT_PREFIX + digest([userId, input.requestId]);
  const payload = digest(input);
  const reviewed = new Map(input.selection.map(row => [row.assetId, row]));
  const ids = [...reviewed.keys()];
  const changedCount = writeTx(getDb().db, tx => {
    // A lost reply can be confirmed even if someone has since edited the equipment.
    const prior = tx.select().from(idempotencyKey).where(eq(idempotencyKey.key, key)).get();
    if (prior) {
      const saved = JSON.parse(prior.responseJson) as { payload: string; changedCount: number };
      if (prior.userId !== userId || saved.payload !== payload) throw conflict("equipment_changed");
      return saved.changedCount;
    }

    const rows = tx.select(categoryReviewFields).from(asset)
      .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
      .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
      .where(and(inArray(asset.id, ids), isNull(asset.replacedByAssetId), inArray(asset.status, ["planned", "installed"])))
      .all();
    const markers = equipmentHouseMarkers(tx, ids);
    const products = reportedProducts(tx, ids);
    if (rows.length !== reviewed.size || rows.some(row => {
      const expected = reviewed.get(row.id);
      const current = categoryReviewDetails(row, products.get(row.id), markers.get(row.id));
      return !expected || row.category !== expected.category || row.updatedAtMs !== expected.updatedAtMs ||
        row.locationId !== expected.locationId || current.houseSymbol !== expected.houseSymbol ||
        current.categoryReviewHash !== expected.categoryReviewHash;
    })) throw conflict("equipment_changed");

    const changes = rows.filter(row => row.category !== input.category);
    const ctx = userContext(session, tx);
    const now = ctx.clock.now();
    if (changes.length) {
      const update = tx.update(asset).set({
        category: input.category,
        updatedAtMs: sql`max(${now}, ${asset.updatedAtMs} + 1)`,
        updatedBy: ctx.actorUserId,
      }).where(inArray(asset.id, changes.map(row => row.id))).run();
      if (update.changes !== changes.length) throw conflict("equipment_changed");
    }
    for (const row of changes) {
      writeAudit(tx, ctx, {
        entityTable: "asset",
        entityId: row.id,
        action: "updated",
        summary: `Equipment category updated for ${row.name}`,
        changes: { category: [row.category, input.category] },
        requestId: input.requestId,
      });
    }
    tx.insert(idempotencyKey).values({
      key, userId, responseJson: JSON.stringify({ payload, changedCount: changes.length }), createdAtMs: now,
    }).run();
    return changes.length;
  });
  if (changedCount > 0) {
    revalidatePath("/equipment");
    revalidatePath("/equipment/systems");
    revalidatePath("/(app)/equipment/[assetId]", "page");
    revalidatePath("/house");
  }
  return { changedCount };
});

/**
 * Remove up to 1,000 current units in one short transaction.
 *
 * "Remove" is the equipment lifecycle transition, never a DELETE: maintenance history and the
 * old HA bindings remain explainable. Retired bindings are ignored by the registry import query,
 * which intentionally makes the same HA devices available to import again.
 */
export const bulkRemoveEquipment = freshAction(bulkRemoveAssetsInput, async (input, session) => {
  const { db } = getDb();
  const result = writeTx(db, (tx) => {
    const ctx = userContext(session, tx);
    const atMs = ctx.clock.now();
    const removedOn = localDateOf(atMs, ctx.tz);
    const rows = tx
      .select({ id: asset.id, name: asset.name, status: asset.status })
      .from(asset)
      .where(
        and(
          inArray(asset.id, input.assetIds),
          isNull(asset.replacedByAssetId),
          inArray(asset.status, ["planned", "installed"]),
        ),
      )
      .all();

    // Refuse the whole request if the list changed between confirmation and submit. No partial
    // batch is surprising, and a refresh gives the household the current set to choose from.
    if (rows.length !== input.assetIds.length) {
      const found = new Set(rows.map((row) => row.id));
      throw conflict("equipment_changed", {
        unavailableAssetIds: input.assetIds.filter((id) => !found.has(id)),
      });
    }

    tx.update(asset)
      .set({
        status: "removed",
        removedOn,
        updatedAtMs: atMs,
        updatedBy: ctx.actorUserId,
      })
      .where(inArray(asset.id, input.assetIds))
      .run();

    retireEquipmentLinks(tx, ctx, input.assetIds, atMs);

    for (const row of rows) {
      writeAudit(tx, ctx, {
        entityTable: "asset",
        entityId: row.id,
        action: "updated",
        summary: `${row.name} marked removed on ${removedOn}`,
        changes: { status: [row.status, "removed"] },
        requestId: input.idempotencyKey,
      });
    }

    return { removedCount: rows.length, removedOn };
  });

  revalidatePath("/equipment");
  revalidatePath("/equipment/systems");
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant");
  revalidatePath("/house");
  for (const assetId of input.assetIds) revalidatePath(`/equipment/${assetId}`);
  return result;
});
