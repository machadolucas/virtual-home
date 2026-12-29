"use server";

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb, readTx, writeTx } from "@/db/client";
import { newId } from "@/db/ids";
import { conditionRule, idempotencyKey } from "@/db/schema";
import { writeAudit } from "@/domain/inventory";
import { action, BATTERY_BATCH_RECEIPT_PREFIX } from "@/server/api/action";
import { conflict, HttpError } from "@/server/api/handler";
import { batteryBatch } from "@/server/queries/assets/batteryBatch";
import { equipmentReminderDefaults } from "@/server/queries/assets/batteryReminders";
import { userContext } from "@/server/queries/settings/household";

const identity = z.string().min(1).max(512);
const limit = 200;
const readInput = z.strictObject({
  expectedAccountId: identity,
  assetIds: z.array(identity).min(1).max(limit).refine(ids => new Set(ids).size === ids.length),
});
const saveInput = z.strictObject({
  expectedAccountId: identity,
  requestId: z.string().min(8).max(200),
  targets: z.array(z.strictObject({
    assetId: identity, registryId: identity, reviewHash: z.string().regex(/^[a-f0-9]{64}$/),
  })).min(1).max(limit).refine(rows =>
    new Set(rows.map(row => row.assetId)).size === rows.length &&
    new Set(rows.map(row => row.registryId)).size === rows.length),
});

export const readBatteryBatch = action(readInput, (input, session) => {
  if (session.user.id !== input.expectedAccountId) throw new HttpError(403, "ha_link_account_changed");
  return readTx(getDb().db, tx => batteryBatch(tx, session.user.id, input.assetIds));
});

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export const saveBatteryBatch = action(saveInput, (input, session) => {
  const userId = session.user.id;
  if (userId !== input.expectedAccountId) throw new HttpError(403, "ha_link_account_changed");
  const key = BATTERY_BATCH_RECEIPT_PREFIX + digest([userId, input.requestId]);
  const payload = digest(input);
  const result = writeTx(getDb().db, tx => {
    const prior = tx.select().from(idempotencyKey).where(eq(idempotencyKey.key, key)).get();
    if (prior) {
      // Confirm a lost reply without restoring a rule later paused or removed.
      const saved = JSON.parse(prior.responseJson) as { payload: string; addedCount: number };
      if (prior.userId !== userId || saved.payload !== payload) throw conflict("reminder_changed");
      return { addedCount: saved.addedCount };
    }

    const review = batteryBatch(tx, userId, input.targets.map(row => row.assetId));
    const current = new Map(review.eligible.map(row => [row.assetId, row]));
    for (const target of input.targets) {
      const row = current.get(target.assetId);
      if (!row || row.registryId !== target.registryId || row.reviewHash !== target.reviewHash) {
        throw conflict("reminder_changed");
      }
    }

    const ctx = userContext(session, tx);
    const at = ctx.clock.now();
    const rules = review.eligible.map(row => ({
      id: newId(), ...equipmentReminderDefaults(row.assetName, row.registryId),
      createdAtMs: at, updatedAtMs: at, createdBy: userId, updatedBy: userId,
    }));
    tx.insert(conditionRule).values(rules).run();
    for (const rule of rules) {
      writeAudit(tx, ctx, {
        entityTable: "condition_rule", entityId: rule.id, action: "created", requestId: input.requestId,
        summary: `low_battery rule “${rule.name}” (entity)`,
      });
    }
    const receipt = { addedCount: rules.length };
    tx.insert(idempotencyKey).values({
      key, userId, responseJson: JSON.stringify({ payload, ...receipt }), createdAtMs: at,
    }).run();
    return receipt;
  });
  revalidatePath("/equipment");
  revalidatePath("/(app)/equipment/[assetId]", "page");
  revalidatePath("/settings/home-assistant");
  return result;
});
