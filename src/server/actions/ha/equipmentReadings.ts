"use server";

import { z } from "zod";
import { getDb, readTx } from "@/db/client";
import { nowMs } from "@/db/ids";
import { loadEnv } from "@/env";
import { action } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { equipmentReadings } from "@/server/queries/ha/equipmentReadings";
import { importSystemReviewInput, verifiedImportAssetIds } from "@/server/queries/ha/importSystemReview";

const input = z.union([
  z.strictObject({
    accountId: importSystemReviewInput.shape.accountId,
    ids: z.array(z.string().min(1).max(512)).min(1).max(500).refine(ids => new Set(ids).size === ids.length),
  }),
  importSystemReviewInput.strict(),
]);

/** Validate the receipt and read the linked equipment and worker cache in the same snapshot. */
export const readEquipmentReadings = action(input, (selection, session) => {
  if (selection.accountId !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const periodMs = loadEnv().VH_WORKER_HEARTBEAT_MS;
  return readTx(getDb().db, tx => {
    const at = nowMs();
    const ids = "ids" in selection ? selection.ids : verifiedImportAssetIds(tx, selection, at);
    if (!ids) throw new HttpError(409, "ha_import_unavailable");
    return equipmentReadings(tx, ids, at, periodMs);
  });
});
