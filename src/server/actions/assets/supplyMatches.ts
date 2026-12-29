"use server";

import { createHash } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { getDb, readTx, writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { asset, assetConsumable, idempotencyKey } from "@/db/schema";
import { writeAudit } from "@/domain/inventory";
import { action, SUPPLY_MATCHES_RECEIPT_PREFIX } from "@/server/api/action";
import { conflict, HttpError } from "@/server/api/handler";
import { saveSupplyMatchesInput, supplyMatches, supplyMatchesInput } from "@/server/queries/assets/supplyMatches";
import { userContext } from "@/server/queries/settings/household";

export const readSupplyMatches = action(supplyMatchesInput, (input, session) => {
  if (input.accountId !== session.user.id) throw new HttpError(403, "account_changed");
  return readTx(getDb().db, db => supplyMatches(db, input));
});

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const saveSupplyMatches = action(saveSupplyMatchesInput, (input, session) => {
  const userId = session.user.id;
  if (input.accountId !== userId) throw new HttpError(403, "account_changed");
  const key = SUPPLY_MATCHES_RECEIPT_PREFIX + digest([userId, input.requestId]);
  const payload = digest(input);
  const ids = input.targets.map(row => row.assetId);
  const result = writeTx(getDb().db, tx => {
    const prior = tx.select().from(idempotencyKey).where(eq(idempotencyKey.key, key)).get();
    if (prior) {
      // Replaying acknowledges the original save. A later manual edit stays untouched.
      const saved = JSON.parse(prior.responseJson) as { payload: string; partId: string; addedCount: number };
      if (prior.userId !== userId || saved.payload !== payload) throw conflict("supply_matches_changed");
      return { addedCount: saved.addedCount, partId: saved.partId };
    }

    const review = supplyMatches(tx, input, ids);
    const current = new Map(review.units.map(unit => [unit.assetId, unit.reviewHash]));
    if (input.targets.some(row => current.get(row.assetId) !== row.reviewHash)) {
      throw conflict("supply_matches_changed");
    }

    const ctx = userContext(session, tx);
    const now = ctx.clock.now();
    const { partId, role, qtyMilli } = review;
    const additions = ids.map(assetId => ({ id: newId(), assetId, partId, role, qtyMilli }));
    tx.insert(assetConsumable).values(additions).run();
    const updated = tx.update(asset).set({
      updatedBy: userId, updatedAtMs: sql`max(${now}, ${asset.updatedAtMs} + 1)`,
    }).where(inArray(asset.id, ids)).run();
    if (updated.changes !== additions.length) throw conflict("supply_matches_changed");
    for (const row of additions) {
      writeAudit(tx, ctx, {
        entityTable: "asset", entityId: row.assetId, action: "updated", requestId: input.requestId,
        summary: `Added ${review.partName} from ${review.sourceName} as a saved supply`,
        changes: { consumable: [null, row] },
      });
    }
    const receipt = { addedCount: additions.length, partId };
    tx.insert(idempotencyKey).values({
      key, userId, responseJson: JSON.stringify({ payload, ...receipt }), createdAtMs: now,
    }).run();
    return receipt;
  });
  revalidatePath("/equipment");
  revalidatePath("/(app)/equipment/[assetId]", "page");
  revalidatePath("/supplies");
  revalidatePath(`/supplies/${result.partId}`);
  revalidatePath("/supplies/shopping");
  revalidatePath("/tasks/new");
  revalidatePath("/(app)/tasks/[id]", "page");
  revalidatePath("/plans/new");
  revalidatePath("/today");
  revalidatePath("/search");
  return result;
});
