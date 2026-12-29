import "server-only";
import { createHash } from "node:crypto";
import type { Db } from "@/db/client";
import { routinePowerSources } from "../settings/system";
import { missingRepairSource, readRepairChoices } from "./repair";

/** One opt-in shortlist for the warnings on screen. Reject a reused address,
 * multiple matches and readings attached to another unit, rule or episode.
 * A full manual search is still available on the original connection. */
export function powerReadingReview(tx: Db, alertIds: string[]) {
  const sources = routinePowerSources(tx, alertIds);
  const choices = sources.slice(0, 8).flatMap(row => {
    const source = missingRepairSource(tx, row.assetId, row.linkId);
    if (!source || source.entityRules || !source.address || source.previousId === source.address) return [];
    const option = readRepairChoices(tx, source).options[0];
    if (!option?.suggested) return [];
    return [{
      alertId: row.alertId, assetId: row.assetId, linkId: row.linkId, room: row.room,
      equipment: source.assetName, previous: source.address, label: option.label, proposed: option.address,
      context: option.context, registryId: option.id, reviewKey: option.reviewKey, suggested: true as const,
    }];
  });
  const reviewKey = createHash("sha256").update(JSON.stringify([alertIds, sources, choices])).digest("hex");
  return { reviewKey, choices, limited: sources.length > 8 };
}
