import "server-only";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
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
    const { hasMore, options } = readRepairChoices(tx, source);
    const option = options[0];
    if (hasMore || options.length !== 1 || option?.evidence !== "reading" || option.otherEquipment.length ||
        option.id === option.address) return [];
    if (tx.get(sql`SELECT 1 FROM condition_rule WHERE ha_entity_registry_id=${option.id}
      UNION ALL SELECT 1 FROM condition_episode WHERE ha_entity_registry_id=${option.id} AND closed_at_ms IS NULL LIMIT 1`)) return [];
    return [{
      alertId: row.alertId, assetId: row.assetId, linkId: row.linkId, room: row.room,
      equipment: source.assetName, previous: source.address, label: option.label, proposed: option.address,
      context: option.context, registryId: option.id, reviewKey: option.reviewKey,
    }];
  });
  const reviewKey = createHash("sha256").update(JSON.stringify([alertIds, sources, choices])).digest("hex");
  return { reviewKey, choices, limited: sources.length > 8 };
}
