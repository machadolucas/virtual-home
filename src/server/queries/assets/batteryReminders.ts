import "server-only";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import {
  asset, assetHaLink, conditionRule, conditionSignal, haDevice, haEntity, haEntityState, haReview, part,
} from "@/db/schema";
import { entityDisplayName } from "../ha/registry";
import type { HaLinkEntry } from "./detail";

export type BatteryReminderRule = Pick<typeof conditionRule.$inferSelect,
  "id" | "name" | "scope" | "thresholdPct" | "clearThresholdPct" | "sustainMinutes" | "clearSustainMinutes">
  & { defaultPartName: string | null };

export interface BatteryReminder {
  registryId: string;
  deviceId: string;
  entityId: string;
  name: string;
  ownership: "this" | "other" | "shared";
  ownerName: string | null;
  /** Visibility for starting a new rule is independent of the current sensor value. */
  eligible: boolean;
  state: string | null;
  stateLastUpdatedMs: number | null;
  isStale: boolean;
  rule: BatteryReminderRule | null;
  disabledRule: BatteryReminderRule | null;
}

/** Mirror the worker's canonical index, assetsForEntity and resolveRule in three batched reads.
 * The equipment badge uses an explicit battery_level link. A reminder can also reach this unit
 * through a whole device, or through an entity linked with a different role. */
export function readBatteryReminders(tx: Db, assetId: string, links: readonly HaLinkEntry[]): BatteryReminder[] {
  const registryIds: string[] = [];
  const deviceIds: string[] = [];
  for (const link of links) {
    if (link.linkState !== "active" && link.linkState !== "renamed") continue;
    if (link.haEntityRegistryId !== null) registryIds.push(link.haEntityRegistryId);
    else if (link.haDeviceId !== null) deviceIds.push(link.haDeviceId);
  }
  return readBatteryRemindersByUnit(tx, [assetId], registryIds, deviceIds).get(assetId) ?? [];
}

/** All owners participate in resolving a reading, even if only one is under review. */
export function readBatteryRemindersByUnit(
  tx: Db, assetIds: string[], registryIds: string[], deviceIds: string[],
): Map<string, BatteryReminder[]> {
  const result = new Map<string, BatteryReminder[]>();
  const requested = new Set(assetIds);
  if (!registryIds.length && !deviceIds.length) return result;

  const deviceReview = alias(haReview, "device_review");
  const readings = tx.select({
    registryId: haEntity.registryId, deviceId: haDevice.deviceId, entityId: haEntity.entityId,
    name: entityDisplayName(), state: haEntityState.state, stateLastUpdatedMs: haEntityState.lastUpdatedMs,
    stale: conditionSignal.isStale, hidden: haEntity.hiddenBy, disabled: haEntity.disabledBy,
    deviceDisabled: haDevice.disabledBy, ignored: haReview.ignored, deviceIgnored: deviceReview.ignored,
  }).from(haDevice)
    .innerJoin(haEntity, and(eq(haEntity.registryId, haDevice.canonicalBatteryEntityId), eq(haEntity.deviceId, haDevice.deviceId)))
    .leftJoin(haEntityState, and(eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId)))
    .leftJoin(conditionSignal, eq(conditionSignal.haEntityRegistryId, haEntity.registryId))
    .leftJoin(haReview, and(eq(haReview.kind, "entity"), eq(haReview.registryId, haEntity.registryId)))
    .leftJoin(deviceReview, and(eq(deviceReview.kind, "device"), eq(deviceReview.registryId, haDevice.deviceId)))
    .where(and(isNull(haDevice.removedAtMs), isNull(haEntity.removedAtMs),
      or(inArray(haEntity.registryId, registryIds), inArray(haDevice.deviceId, deviceIds))))
    .orderBy(asc(haEntity.entityId), asc(haEntity.registryId)).all();
  if (!readings.length) return result;

  const ids = readings.map(row => row.registryId);
  const owners = tx.select({
    registryId: assetHaLink.haEntityRegistryId, deviceId: assetHaLink.haDeviceId, id: asset.id, name: asset.name,
  }).from(assetHaLink).innerJoin(asset, eq(asset.id, assetHaLink.assetId))
    .where(and(inArray(assetHaLink.linkState, ["active", "renamed"]), or(
      inArray(assetHaLink.haEntityRegistryId, ids),
      and(isNull(assetHaLink.haEntityRegistryId), inArray(assetHaLink.haDeviceId, readings.map(row => row.deviceId))),
    ))).all();
  const direct = Map.groupBy(owners, row => row.registryId);
  const devices = Map.groupBy(owners.filter(row => row.registryId === null), row => row.deviceId);

  const rules = tx.select({
    rule: {
      id: conditionRule.id, name: conditionRule.name, scope: conditionRule.scope,
      thresholdPct: conditionRule.thresholdPct, clearThresholdPct: conditionRule.clearThresholdPct,
      sustainMinutes: conditionRule.sustainMinutes, clearSustainMinutes: conditionRule.clearSustainMinutes,
      defaultPartName: part.name,
    },
    enabled: conditionRule.enabled, assetId: conditionRule.assetId, registryId: conditionRule.haEntityRegistryId,
  }).from(conditionRule).leftJoin(part, eq(part.id, conditionRule.defaultPartId))
    .where(and(eq(conditionRule.kind, "low_battery"), or(
    and(eq(conditionRule.scope, "entity"), inArray(conditionRule.haEntityRegistryId, ids)),
    and(eq(conditionRule.scope, "asset"), inArray(conditionRule.assetId, [...new Set(owners.map(row => row.id))])),
    and(eq(conditionRule.scope, "all_batteries"), eq(conditionRule.enabled, true)),
  ))).orderBy(asc(conditionRule.id)).all();
  const global = rules.find(row => row.rule.scope === "all_batteries")?.rule ?? null;
  const byReading = Map.groupBy(rules.filter(row => row.rule.scope === "entity"), row => row.registryId);
  const byUnit = Map.groupBy(rules.filter(row => row.rule.scope === "asset"), row => row.assetId);

  for (const row of readings) {
    const linked = direct.get(row.registryId);
    const whole = devices.get(row.deviceId);
    const candidates = new Map((linked ?? whole ?? []).map(owner => [owner.id, owner.name]));
    const shared = candidates.size > 1;
    const specific = byReading.get(row.registryId) ?? [];
    const unitRules = [...candidates.keys()].flatMap(id => byUnit.get(id)?.filter(rule => rule.enabled).slice(0, 1) ?? []);
    // Two owners with their own rules have no guaranteed lookup order. Don't claim a winner.
    const rule = specific.find(entry => entry.enabled)?.rule
      ?? (unitRules.length > 1 ? null : unitRules[0]?.rule ?? global);
    // A link may have changed since the record was read. Never use a stale owner for setup.
    const related = new Set([...(linked ?? []), ...(whole ?? [])].map(owner => owner.id));
    for (const assetId of related) {
      if (!requested.has(assetId)) continue;
      const disabledRule = specific.find(entry => !entry.enabled)?.rule
        ?? (candidates.has(assetId) ? byUnit.get(assetId)?.find(entry => !entry.enabled)?.rule : null) ?? null;
      const entries = result.get(assetId) ?? [];
      entries.push({
        registryId: row.registryId, deviceId: row.deviceId, entityId: row.entityId, name: row.name ?? row.entityId,
        ownership: shared ? "shared" : candidates.has(assetId) ? "this" : "other",
        ownerName: shared ? null : candidates.values().next().value ?? null,
        eligible: !row.ignored && !row.deviceIgnored && row.hidden === null && row.disabled === null && row.deviceDisabled === null,
        state: row.state, stateLastUpdatedMs: row.stateLastUpdatedMs, isStale: row.stale ?? false,
        rule, disabledRule,
      });
      result.set(assetId, entries);
    }
  }
  return result;
}

/** Both setup shortcuts inherit the household thresholds and timing, including future edits. */
export function equipmentReminderDefaults(assetName: string, registryId: string) {
  return {
    kind: "low_battery", name: `Low battery · ${assetName}`.slice(0, 200),
    scope: "entity", haEntityRegistryId: registryId,
    titleTemplate: "Replace battery: {{asset}}", enabled: true, priority: "normal", assignmentMode: "shared",
  } as const;
}
