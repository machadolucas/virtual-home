"use server";

import { createHash } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb, writeTx } from "@/db/client";
import { asset, idempotencyKey } from "@/db/schema";
import { writeAudit } from "@/domain/inventory";
import { isValidLocalDate, localDateOf } from "@/domain/time";
import { installationDateLabel } from "@/features/assets/installationDate";
import { PLACEMENT_SYMBOLS } from "@/house/model/placementSymbols";
import { action, INSTALLATION_DATES_RECEIPT_PREFIX } from "@/server/api/action";
import { badRequest, conflict, HttpError } from "@/server/api/handler";
import { missingInstallation } from "@/server/queries/assets/list";
import { equipmentHouseSymbols } from "@/server/queries/equipmentHouse";
import { userContext } from "@/server/queries/settings/household";

const identity = z.string().min(1).max(128);
const input = z.strictObject({
  expectedAccountId: identity,
  requestId: z.string().min(8).max(200),
  installedOn: z.string().max(10),
  installedOnPrecision: z.enum(["year", "month", "exact"]),
  selection: z.array(z.strictObject({
    assetId: identity,
    updatedAtMs: z.number().int().nonnegative(),
    precision: z.literal("unknown").nullable(),
    houseSymbol: z.enum(PLACEMENT_SYMBOLS).nullable(),
  })).min(1).max(200).refine(rows => new Set(rows.map(row => row.assetId)).size === rows.length),
});

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Fill only previously undated equipment. Schedule anchors and service history are independent. */
export const fillInstallationDates = action(input, (review, session) => {
  const { installedOn, installedOnPrecision, selection, requestId } = review;
  const userId = session.user.id;
  if (review.expectedAccountId !== userId) throw new HttpError(403, "equipment_account_changed");
  // For partial dates the first day of the period is a storage convention, never an exact day.
  if (!isValidLocalDate(installedOn) || installedOn.startsWith("0000-") ||
      (installedOnPrecision === "month" && !installedOn.endsWith("-01")) ||
      (installedOnPrecision === "year" && !installedOn.endsWith("-01-01"))) {
    throw badRequest("installation_date_invalid");
  }

  const key = INSTALLATION_DATES_RECEIPT_PREFIX + digest([userId, requestId]);
  const payload = digest(review);
  const ids = selection.map(item => item.assetId);
  const result = writeTx(getDb().db, tx => {
    const prior = tx.select().from(idempotencyKey).where(eq(idempotencyKey.key, key)).get();
    if (prior) {
      // Confirm a lost reply even if the date has subsequently been edited or cleared.
      const saved = JSON.parse(prior.responseJson) as { payload: string; changedCount: number };
      if (prior.userId !== userId || saved.payload !== payload) throw conflict("equipment_changed");
      return { changedCount: saved.changedCount };
    }

    const ctx = userContext(session, tx);
    const now = ctx.clock.now();
    if (installedOn > localDateOf(now, ctx.tz)) throw badRequest("installation_date_future");

    const rows = tx.select({
      id: asset.id, name: asset.name, category: asset.category, status: asset.status,
      isVirtual: asset.isVirtual, updatedAtMs: asset.updatedAtMs, replacedByAssetId: asset.replacedByAssetId,
      removedOn: asset.removedOn, installedOn: asset.installedOn, installedOnPrecision: asset.installedOnPrecision,
    }).from(asset).where(inArray(asset.id, ids)).all();
    const byId = new Map(rows.map(row => [row.id, row]));
    const symbols = equipmentHouseSymbols(tx, ids);
    for (const item of selection) {
      const row = byId.get(item.assetId);
      if (!row || row.updatedAtMs !== item.updatedAtMs || missingInstallation(row)?.precision !== item.precision ||
          (symbols.get(row.id) ?? null) !== item.houseSymbol) throw conflict("equipment_changed");
    }

    const update = tx.update(asset).set({
      installedOn, installedOnPrecision, updatedBy: userId,
      updatedAtMs: sql`max(${now}, ${asset.updatedAtMs} + 1)`,
    }).where(inArray(asset.id, ids)).run();
    if (update.changes !== ids.length) throw conflict("equipment_changed");
    const label = installationDateLabel(review);
    for (const row of rows) {
      writeAudit(tx, ctx, {
        entityTable: "asset", entityId: row.id, action: "updated", requestId,
        summary: `Recorded installation of ${row.name} · ${label}`,
        changes: { installedOn: [null, installedOn], installedOnPrecision: [row.installedOnPrecision, installedOnPrecision] },
      });
    }
    const receipt = { changedCount: update.changes };
    tx.insert(idempotencyKey).values({
      key, userId, responseJson: JSON.stringify({ payload, ...receipt }), createdAtMs: now,
    }).run();
    return receipt;
  });

  revalidatePath("/equipment");
  revalidatePath("/(app)/equipment/[assetId]", "page");
  revalidatePath("/plans/new");
  revalidatePath("/(app)/plans/[id]", "page");
  return result;
});
