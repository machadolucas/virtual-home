"use server";

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect, RedirectType } from "next/navigation";
import { getDb, writeTx } from "@/db/client";
import { idempotencyKey } from "@/db/schema";
import { EQUIPMENT_REPLACE_RECEIPT_PREFIX, freshAction } from "@/server/api/action";
import { conflict, HttpError } from "@/server/api/handler";
import { runOperation } from "@/server/operations/core";
import { bindOperation } from "@/server/operations/web";
import * as operations from "@/server/operations/assets/equipment";

export const createEquipment = bindOperation(operations.createEquipment, false);
export const createEquipmentDraft = bindOperation(operations.createEquipmentDraft, false);
export const createEquipmentFromFile = bindOperation(operations.createEquipmentFromFile, false);
export const saveNameplateIdentifiers = bindOperation(operations.saveNameplateIdentifiers, false);
export const updateEquipment = bindOperation(operations.updateEquipment, false);
export const setConsumables = bindOperation(operations.setConsumables, false);
export const retireEquipment = bindOperation(operations.retireEquipment, false);

// Keep existing browser retries on their original keys. A membership move needs a payload-bound
// receipt in the same transaction as the swap. MCP uses its own request and approval receipts.
const replacementInput = operations.replaceEquipment.input.transform(input => ({
  input, idempotencyKey: input.review?.moveSystems ? undefined : input.idempotencyKey,
}));
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const replaceEquipment = freshAction(replacementInput, ({ input }, session) => {
  const userId = session.user.id;
  if (input.review && input.review.accountId !== userId) throw new HttpError(403, "account_changed");
  const execute = () => runOperation(operations.replaceEquipment, input, session);
  const result = input.review?.moveSystems && input.idempotencyKey ? writeTx(getDb().db, tx => {
    const key = EQUIPMENT_REPLACE_RECEIPT_PREFIX + digest([userId, input.idempotencyKey]);
    const payload = digest(input);
    const prior = tx.select().from(idempotencyKey).where(eq(idempotencyKey.key, key)).get();
    if (prior) {
      const saved = JSON.parse(prior.responseJson) as { payload: string; result: ReturnType<typeof execute> };
      if (prior.userId !== userId || saved.payload !== payload) throw conflict("replacement_changed");
      return saved.result;
    }
    const result = execute();
    tx.insert(idempotencyKey).values({
      key, userId, createdAtMs: Date.now(), responseJson: JSON.stringify({ payload, result }),
    }).run();
    return result;
  }) : execute();
  for (const path of result.paths) revalidatePath(path);
  return result.data;
});

export async function replaceEquipmentAndOpen(input: unknown) {
  const result = await replaceEquipment(input);
  if (!result.ok) return result;

  // Let Next apply the invalidation and navigate together. A subsequent client push can lose to a
  // refresh of the old intercepted record and its retained background.
  redirect(`/equipment/${result.data.newAssetId}`, RedirectType.push);
}
