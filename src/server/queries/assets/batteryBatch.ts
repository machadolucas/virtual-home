import "server-only";
import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import type { Db } from "@/db/client";
import {
  asset, assetHaLink, conditionEpisode, haEntity, maintenanceOccurrence as task, OCCURRENCE_OPEN_STATUSES,
} from "@/db/schema";
import { HttpError } from "@/server/api/handler";
import { readHouseholdRow } from "@/server/queries/settings/household";
import { readBatteryRemindersByUnit } from "./batteryReminders";

export type BatterySkipReason = "equipment" | "reading" | "shared" | "hidden" | "enabled" | "paused" | "open_work";
export interface BatteryBatchReview {
  low: number;
  clear: number;
  sustain: number;
  recovery: number;
  eligible: {
    assetId: string;
    assetName: string;
    registryId: string;
    deviceId: string;
    entityId: string;
    reviewHash: string;
  }[];
  skipped: { assetId: string; reason: BatterySkipReason }[];
}

/** Resolve only the directory's explicit battery levels. The per-unit editor can review
 * other sources, such as a reading inherited through a link to the entire device. */
export function batteryBatch(tx: Db, accountId: string, assetIds: string[]): BatteryBatchReview {
  const household = readHouseholdRow(tx);
  const defaults = {
    low: household.batteryThresholdPct, clear: household.batteryClearPct,
    sustain: household.batterySustainMinutes, recovery: household.batteryClearSustainMinutes,
  };
  if (defaults.low >= defaults.clear) throw new HttpError(409, "rule_thresholds_invalid");

  // A partial unique index permits one battery_level link per unit.
  const units = tx.select({
    assetId: asset.id, assetName: asset.name, version: asset.updatedAtMs,
    linkId: assetHaLink.id, registryId: haEntity.registryId, platform: haEntity.platform, uniqueId: haEntity.uniqueId,
  }).from(asset)
    .leftJoin(assetHaLink, and(eq(assetHaLink.assetId, asset.id), eq(assetHaLink.linkKind, "entity"),
      eq(assetHaLink.role, "battery_level"), inArray(assetHaLink.linkState, ["active", "renamed"])))
    .leftJoin(haEntity, eq(haEntity.registryId, assetHaLink.haEntityRegistryId))
    .where(and(inArray(asset.id, assetIds), eq(asset.status, "installed"), isNull(asset.replacedByAssetId),
      eq(asset.isVirtual, false), ne(asset.category, "software"))).all();
  const byId = new Map(units.map(unit => [unit.assetId, unit]));
  const registryIds = units.flatMap(unit => unit.registryId ? [unit.registryId] : []);
  const sources = readBatteryRemindersByUnit(tx, assetIds, registryIds, []);

  // A reading can move and a recovered episode can still have an unfinished task.
  const episodes = tx.select({
    assetId: conditionEpisode.assetId, registryId: conditionEpisode.haEntityRegistryId,
  }).from(conditionEpisode).where(and(isNull(conditionEpisode.closedAtMs),
    or(inArray(conditionEpisode.assetId, assetIds), inArray(conditionEpisode.haEntityRegistryId, registryIds)))).all();
  const tasks = tx.select({ assetId: task.assetId, registryId: conditionEpisode.haEntityRegistryId })
    .from(task).leftJoin(conditionEpisode, eq(conditionEpisode.id, task.conditionEpisodeId))
    .where(and(eq(task.source, "condition"), inArray(task.status, OCCURRENCE_OPEN_STATUSES),
      or(inArray(task.assetId, assetIds), inArray(conditionEpisode.haEntityRegistryId, registryIds)))).all();
  const work = [...episodes, ...tasks];
  const busyUnits = new Set(work.map(row => row.assetId));
  const busyReadings = new Set(work.map(row => row.registryId));

  const result: BatteryBatchReview = { ...defaults, eligible: [], skipped: [] };
  for (const assetId of assetIds) {
    const unit = byId.get(assetId);
    const reading = sources.get(assetId)?.find(row => row.registryId === unit?.registryId);
    const skip = (reason: BatterySkipReason) => result.skipped.push({ assetId, reason });
    if (!unit) skip("equipment");
    else if (!reading) skip("reading");
    else if (reading.ownership !== "this") skip("shared");
    else if (!reading.eligible) skip("hidden");
    else if (reading.rule) skip("enabled");
    else if (reading.disabledRule) skip("paused");
    else if (busyUnits.has(assetId) || busyReadings.has(reading.registryId)) skip("open_work");
    else {
      const { deviceId, registryId, entityId } = reading;
      // The percentage and timestamps of new observations can change during review.
      // Bind the rule to its reviewed identities, equipment, address and policy instead.
      const reviewHash = createHash("sha256").update(JSON.stringify([
        accountId, defaults, unit, deviceId, entityId,
      ])).digest("hex");
      result.eligible.push({ assetId, assetName: unit.assetName, deviceId, registryId, entityId, reviewHash });
    }
  }
  return result;
}
