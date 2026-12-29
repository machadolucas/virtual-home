"use server";

import { revalidatePath } from "next/cache";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { getDb, writeTx } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { asset, conditionEpisode, conditionRule, maintenanceOccurrence } from "@/db/schema";
import { writeAudit } from "@/domain/inventory";
import { action } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { readBatteryReminders } from "@/server/queries/assets/batteryReminders";
import { readHaLinks } from "@/server/queries/assets/detail";
import { readHouseholdRow, userContext } from "@/server/queries/settings/household";

const identity = z.string().min(1).max(512);
const input = z.strictObject({
  expectedAccountId: identity, assetId: identity, assetName: identity, deviceId: identity, registryId: identity,
  low: z.number().int().min(0).max(100), clear: z.number().int().min(0).max(100),
  sustain: z.number().int().nonnegative(), recovery: z.number().int().nonnegative(),
});

/** Add one rule for an unambiguous reading. Never override an existing policy or start work here. */
export const startEquipmentReminder = action(input, (review, session) => {
  const { db } = getDb();
  const ruleId = writeTx(db, tx => {
    if (session.user.id !== review.expectedAccountId) throw new HttpError(403, "ha_link_account_changed");
    const unit = tx.select({ name: asset.name }).from(asset).where(and(
      eq(asset.id, review.assetId), eq(asset.status, "installed"), isNull(asset.replacedByAssetId),
    )).get();
    if (!unit || unit.name !== review.assetName) throw new HttpError(409, "reminder_changed");

    const household = readHouseholdRow(tx);
    if (household.batteryThresholdPct !== review.low || household.batteryClearPct !== review.clear ||
        household.batterySustainMinutes !== review.sustain || household.batteryClearSustainMinutes !== review.recovery ||
        review.low >= review.clear) throw new HttpError(409, "reminder_changed");

    const source = readBatteryReminders(tx, review.assetId, readHaLinks(tx, review.assetId))
      .find(row => row.registryId === review.registryId && row.deviceId === review.deviceId);
    if (!source?.eligible || source.ownership !== "this" || source.rule || source.disabledRule) {
      throw new HttpError(409, "reminder_changed");
    }
    const alert = tx.select({ id: conditionEpisode.id }).from(conditionEpisode).where(and(
      isNull(conditionEpisode.closedAtMs),
      or(eq(conditionEpisode.haEntityRegistryId, source.registryId), eq(conditionEpisode.assetId, review.assetId)),
    )).get();
    const task = tx.select({ id: maintenanceOccurrence.id }).from(maintenanceOccurrence).where(and(
      eq(maintenanceOccurrence.assetId, review.assetId), eq(maintenanceOccurrence.source, "condition"),
      inArray(maintenanceOccurrence.status, ["due", "pending"]),
    )).get();
    if (alert || task) throw new HttpError(409, "reminder_open_work");

    const id = newId();
    const at = nowMs();
    const ctx = userContext(session, tx);
    const name = `Low battery · ${unit.name}`.slice(0, 200);
    tx.insert(conditionRule).values({
      id, kind: "low_battery", name, scope: "entity", haEntityRegistryId: source.registryId,
      titleTemplate: "Replace battery: {{asset}}", enabled: true, priority: "normal", assignmentMode: "shared",
      createdAtMs: at, updatedAtMs: at, createdBy: ctx.actorUserId, updatedBy: ctx.actorUserId,
    }).run();
    writeAudit(tx, ctx, {
      entityTable: "condition_rule", entityId: id, action: "created",
      summary: `low_battery rule “${name}” (entity)`,
    });
    return id;
  });
  revalidatePath(`/equipment/${review.assetId}`);
  revalidatePath("/settings/home-assistant");
  return { ruleId };
});
