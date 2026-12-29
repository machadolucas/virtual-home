"use server";

import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb, writeTx } from "@/db/client";
import { asset, idempotencyKey } from "@/db/schema";
import { writeAudit } from "@/domain/inventory";
import { action, HOUSE_ROOMS_RECEIPT_PREFIX } from "@/server/api/action";
import { conflict, HttpError } from "@/server/api/handler";
import { equipmentRoomDifferences, type RoomDifference } from "@/server/queries/assets/roomDifferences";
import { userContext } from "@/server/queries/settings/household";

const id = z.string().min(1).max(240);
const row = z.strictObject({
  assetId: id, name: z.string().min(1).max(500),
  assignedId: id, assignedPath: z.string().min(1).max(1000),
  mappedId: id, mappedPath: z.string().min(1).max(1000),
  placementId: id, updatedAtMs: z.number().int().nonnegative(),
});
const input = z.strictObject({
  accountId: id, idempotencyKey: z.string().min(8).max(200),
  rows: z.array(row).min(1).max(200).refine(rows => new Set(rows.map(item => item.assetId)).size === rows.length),
}).transform(({ idempotencyKey: requestId, ...selection }) => ({ requestId, selection }));
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function stillMatches(current: RoomDifference | undefined, expected: RoomDifference) {
  return current && current.updatedAtMs === expected.updatedAtMs && current.name === expected.name &&
    current.placementId === expected.placementId && current.assignedId === expected.assignedId &&
    current.assignedPath === expected.assignedPath && current.mappedId === expected.mappedId &&
    current.mappedPath === expected.mappedPath;
}

/** Remove the reviewed overrides only. Future moves follow House without a second room edit. */
export const saveHouseRooms = action(input, ({ requestId, selection }, session) => {
  const userId = session.user.id;
  if (selection.accountId !== userId) throw new HttpError(403, "account_changed");
  const key = HOUSE_ROOMS_RECEIPT_PREFIX + digest([userId, requestId]);
  const payload = digest(selection);
  const ids = selection.rows.map(item => item.assetId);
  const updatedCount = writeTx(getDb().db, tx => {
    const previous = tx.select().from(idempotencyKey)
      .where(and(eq(idempotencyKey.key, key), eq(idempotencyKey.userId, userId))).get();
    if (previous) {
      const saved = JSON.parse(previous.responseJson) as { payload: string; updatedCount: number };
      if (saved.payload !== payload) throw conflict("equipment_changed");
      return saved.updatedCount;
    }

    // A placement or room can change without bumping the equipment timestamp.
    const current = equipmentRoomDifferences(tx, ids);
    if (selection.rows.some(item => !stillMatches(current.get(item.assetId), item))) {
      throw conflict("equipment_changed");
    }
    const ctx = userContext(session, tx);
    const now = ctx.clock.now();
    const update = tx.update(asset).set({
      locationId: null, updatedBy: userId, updatedAtMs: sql`max(${now}, ${asset.updatedAtMs} + 1)`,
    }).where(inArray(asset.id, ids)).run();
    if (update.changes !== ids.length) throw conflict("equipment_changed");
    for (const item of current.values()) {
      writeAudit(tx, ctx, {
        entityTable: "asset", entityId: item.assetId, action: "updated", requestId,
        summary: `${item.name} now follows House in ${item.mappedPath}`,
        changes: { locationId: [item.assignedId, null] },
      });
    }
    tx.insert(idempotencyKey).values({
      key, userId, createdAtMs: now, responseJson: JSON.stringify({ payload, updatedCount: ids.length }),
    }).run();
    return ids.length;
  });
  revalidatePath("/equipment");
  revalidatePath("/equipment/systems");
  revalidatePath("/(app)/equipment/[assetId]", "page");
  revalidatePath("/house");
  revalidatePath("/search");
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant");
  return { updatedCount };
});
