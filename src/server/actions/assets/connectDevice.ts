"use server";

import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb, writeTx } from "@/db/client";
import { nowMs } from "@/db/ids";
import { haDevice, idempotencyKey } from "@/db/schema";
import { resolveAlert } from "@/domain/inventory";
import { action, DEVICE_LINK_RECEIPT_PREFIX } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import { userContext } from "@/server/queries/settings/household";
import { equipmentDeviceChoices, linkTarget } from "@/server/queries/ha/equipmentDevices";
import { insertDeviceLink, insertEntityLink } from "./linkWrites";

const input = z.strictObject({
  assetId: z.string().min(1).max(240), deviceId: z.string().min(1).max(240),
  expectedAccountId: z.string().min(1).max(240), reviewKey: z.string().regex(/^[a-f0-9]{64}$/),
  includeBattery: z.boolean(), idempotencyKey: z.string().min(8).max(200),
}).transform(({ idempotencyKey: requestId, ...selection }) => ({ requestId, selection }));

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Confirm the complete selection inside the same transaction as both links and their retry receipt. */
export const connectEquipmentDevice = action(input, ({ requestId, selection }, session) => {
  const { assetId, deviceId, includeBattery, expectedAccountId, reviewKey } = selection;
  const userId = session.user.id;
  if (expectedAccountId !== userId) throw new HttpError(403, "ha_link_account_changed");
  const key = DEVICE_LINK_RECEIPT_PREFIX + hash([userId, requestId]);
  const payload = hash(selection);
  const result = mapDomainErrors(() => writeTx(getDb().db, tx => {
    const prior = tx.select().from(idempotencyKey)
      .where(and(eq(idempotencyKey.key, key), eq(idempotencyKey.userId, userId))).get();
    if (prior) {
      const receipt = JSON.parse(prior.responseJson) as { payload: string; linkId: string; batteryLinked: boolean };
      if (payload !== receipt.payload) throw new HttpError(409, "ha_device_changed");
      return { linkId: receipt.linkId, batteryLinked: receipt.batteryLinked };
    }

    const target = linkTarget(tx, assetId);
    const device = target && equipmentDeviceChoices(tx, target, { deviceId }).devices[0];
    if (!device || device.reviewKey !== reviewKey || (includeBattery && !device.battery)) {
      throw new HttpError(409, "ha_device_changed");
    }
    const ctx = userContext(session, tx);
    const atMs = nowMs();
    const linkId = insertDeviceLink(tx, ctx, { assetId, deviceId, role: device.role, atMs });
    if (includeBattery) {
      const registryId = tx.select({ id: haDevice.canonicalBatteryEntityId }).from(haDevice)
        .where(eq(haDevice.deviceId, deviceId)).get()?.id;
      if (!registryId) throw new HttpError(409, "ha_device_changed");
      insertEntityLink(tx, ctx, { assetId, registryId, role: "battery_level", atMs });
    }
    resolveAlert(tx, ctx, `ha_link_missing:asset:${assetId}`);
    const saved = { linkId, batteryLinked: includeBattery };
    tx.insert(idempotencyKey).values({ key, userId, createdAtMs: atMs, responseJson: JSON.stringify({ payload, ...saved }) }).run();
    return saved;
  }));
  revalidatePath(`/equipment/${assetId}`);
  revalidatePath("/equipment");
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant");
  return result;
});
