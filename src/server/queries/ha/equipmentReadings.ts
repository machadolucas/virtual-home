import "server-only";
import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import type { Db } from "@/db/client";
import { equipmentDirectoryLocationId } from "@/db/equipmentLocation";
import { asset, assetHaLink, haDevice, haEntity, haEntityState, haReview, location } from "@/db/schema";
import { readableEntityName } from "@/domain/haReadings";
import { classifyState } from "@/house/store/haStore";
import { readIntegrationStatus, workerAlive } from "@/server/ha/status";

export type ReadingKind = "light" | "power" | "temperature" | "humidity" | "switch" | "occupancy" | "door" | "window";

export interface EquipmentReading {
  kind: ReadingKind;
  address: string;
  name: string;
  assetIds: string[];
  /** W, °C, %, or the HA binary state. */
  value: number | "on" | "off" | null;
  status: "available" | "stale" | "unavailable" | "pending";
  /** When the worker observed this valid state, independent of HA's last change. */
  reportedAtMs: number | null;
  /** Older measurements can come from the most recent worker snapshot. */
  updatedAtMs: number | null;
}

export interface EquipmentReadings {
  sampledAtMs: number;
  awaitingReadings: boolean;
  connected: boolean;
  workerAlive: boolean;
  units: { id: string; name: string; room: string | null }[];
  readings: EquipmentReading[];
}

function selectedUnits(tx: Db, ids: string[]): EquipmentReadings["units"] {
  const parent = alias(location, "parent");
  return tx.select({
    id: asset.id, name: asset.name, assigned: asset.locationId,
    place: location.name, parentName: parent.name, kind: location.kind,
  }).from(asset)
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(parent, eq(parent.id, location.parentId))
    .where(and(
      inArray(asset.id, ids), eq(asset.status, "installed"), isNull(asset.replacedByAssetId),
      isNull(asset.removedOn), eq(asset.isVirtual, false), ne(asset.category, "software"),
    )).orderBy(asset.name, asset.id).all().map(({ id, name, place, parentName, assigned, kind }) => ({
      id, name, room: place && parentName && (assigned || kind !== "floor") ? parentName + " · " + place : place,
    }));
}

/** Both paths use the same visibility rules, even for an explicitly linked entity. */
function linkedRows(tx: Db, ids: string[], path: "entity" | "device") {
  const deviceReview = alias(haReview, "device_review");
  return tx.select({
    assetId: assetHaLink.assetId, created: assetHaLink.createdAtMs, changed: assetHaLink.linkStateChangedAtMs,
    registryId: haEntity.registryId, address: haEntity.entityId, domain: haEntity.domain,
    name: haEntity.name, originalName: haEntity.originalName, deviceClass: haEntity.deviceClass,
    originalClass: haEntity.originalDeviceClass, unit: haEntity.unitOfMeasurement,
    liveRestored: haEntity.liveRestored, liveAt: haEntity.liveAtMs, liveState: haEntity.liveState,
    raw: haEntityState.state, attributes: haEntityState.attributesJson,
    observed: haEntityState.observedAtMs, updated: haEntityState.lastUpdatedMs,
  }).from(assetHaLink)
    .innerJoin(haEntity, path === "entity" ? eq(haEntity.registryId, assetHaLink.haEntityRegistryId)
      : eq(haEntity.deviceId, assetHaLink.haDeviceId))
    .leftJoin(haDevice, eq(haDevice.deviceId, haEntity.deviceId))
    .leftJoin(haEntityState, and(
      eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId),
    ))
    .leftJoin(haReview, and(eq(haReview.kind, "entity"), eq(haReview.registryId, haEntity.registryId), eq(haReview.ignored, true)))
    .leftJoin(deviceReview, and(eq(deviceReview.kind, "device"), eq(deviceReview.registryId, haDevice.deviceId), eq(deviceReview.ignored, true)))
    .where(and(
      inArray(assetHaLink.assetId, ids), eq(assetHaLink.linkKind, path), inArray(assetHaLink.linkState, ["active", "renamed"]),
      isNull(haReview.registryId), isNull(deviceReview.registryId), isNull(haDevice.disabledBy), isNull(haDevice.removedAtMs),
      isNull(haEntity.disabledBy), isNull(haEntity.hiddenBy), isNull(haEntity.removedAtMs), isNull(haEntity.entityCategory),
      ne(haEntity.registryId, haEntity.entityId), inArray(haEntity.domain, ["light", "switch", "sensor", "binary_sensor"]),
      or(isNull(haEntity.stateClass), eq(haEntity.stateClass, "measurement")),
    )).all();
}

type Linked = ReturnType<typeof linkedRows>[number];

const metadata = z.object({
  device_class: z.string().optional(), unit_of_measurement: z.string().optional(),
  friendly_name: z.string().optional(), restored: z.boolean().optional(),
});
function attributes(json: string | null) {
  try {
    return metadata.parse(json ? JSON.parse(json) : {});
  } catch {
    return null;
  }
}

function readingKind(domain: string, cls: string | undefined, unit: string | undefined): ReadingKind | null {
  if (domain === "sensor") {
    if (cls === "power" && (unit === "W" || unit === "kW" || unit === "mW")) return cls;
    if (cls === "temperature" && (unit === "°C" || unit === "°F")) return cls;
    if (cls === "humidity" && unit === "%") return cls;
    return null;
  }
  if (unit) return null;
  if (domain === "light" && !cls) return "light";
  if (domain === "switch" && (!cls || cls === "switch" || cls === "outlet")) return "switch";
  if (domain === "binary_sensor" && (cls === "occupancy" || cls === "door" || cls === "window")) return cls;
  return null;
}

function measuredValue(kind: ReadingKind, unit: string | undefined, raw: string): EquipmentReading["value"] {
  if (kind !== "power" && kind !== "temperature" && kind !== "humidity") {
    return raw === "on" || raw === "off" ? raw : null;
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) return null;
  let value = Number(raw);
  if (unit === "kW") value *= 1000;
  if (unit === "mW") value /= 1000;
  if (unit === "°F") value = (value - 32) * 5 / 9;
  if (kind === "humidity" && (value < 0 || value > 100)) return null;
  return Number.isFinite(value) ? value : null;
}

function reading(row: Linked, owners: Map<string, number>, now: number, connected: boolean): EquipmentReading | "metadata" | null {
  const { address, observed, updated, raw } = row;
  if (!address.startsWith(row.domain + ".")) return null;
  // Never attribute an old observation to a newly connected owner. A duplicate path
  // on the same unit is fine if an earlier link still covers that observation.
  const pending = observed === null || observed < Math.max(...owners.values());
  const state = attributes(pending ? null : row.attributes);
  const registryClass = (row.deviceClass ?? row.originalClass)?.trim() || undefined;
  const registryUnit = row.unit?.trim().normalize("NFKC") || undefined;
  const stateClass = state?.device_class?.trim() || undefined;
  const stateUnit = state?.unit_of_measurement?.trim().normalize("NFKC") || undefined;
  if ((registryClass && stateClass && registryClass !== stateClass) ||
      (registryUnit && stateUnit && registryUnit !== stateUnit)) return null;
  const unit = registryUnit ?? stateUnit;
  const kind = readingKind(row.domain, registryClass ?? stateClass, unit);
  // Keep the actual kind unknown until a current report supplies the missing
  // metadata. A reporting switch can share a plug with a still-silent meter.
  if (!kind && pending) {
    if (row.domain === "binary_sensor" && !registryClass && !unit) return "metadata";
    if (row.domain === "sensor" && (!registryClass || !unit) &&
      (!registryClass || ["power", "temperature", "humidity"].includes(registryClass)) &&
      (!unit || ["W", "mW", "kW", "°C", "°F", "%"].includes(unit))) return "metadata";
  }
  if (!kind) return null;
  const name = readableEntityName(row.name?.trim() || state?.friendly_name?.trim() || row.originalName, address);
  const result: EquipmentReading = {
    address, name, kind, assetIds: [...owners.keys()].sort(), reportedAtMs: null, updatedAtMs: null, value: null,
    status: pending ? "pending" : "unavailable",
  };
  if (pending || observed > now || observed <= 0 || updated === null || updated <= 0 || updated > now ||
      !raw || !state || state.restored) return result;
  // A later registry snapshot can invalidate a cached reading. It is never a source of values.
  if ((row.liveRestored && (row.liveAt === null || row.liveAt >= observed)) ||
      (row.liveAt !== null && row.liveAt > observed &&
        (!row.liveState || row.liveState === "unknown" || row.liveState === "unavailable"))) return result;
  const value = measuredValue(kind, unit, raw.trim());
  if (value === null) return result;
  const fresh = classifyState({ entityId: address, state: raw, lastUpdated: updated, deviceClass: kind },
    connected ? "open" : "closed", now) === "live";
  return { ...result, value, reportedAtMs: observed, updatedAtMs: updated, status: fresh ? "available" : "stale" };
}

export function equipmentReadings(tx: Db, ids: string[], sampledAtMs: number, periodMs: number): EquipmentReadings {
  const status = readIntegrationStatus(tx);
  const alive = workerAlive(status, sampledAtMs, periodMs);
  const connected = alive && status?.state === "subscribed";
  const units = selectedUnits(tx, ids);
  const readings: EquipmentReading[] = [];
  let awaitingReadings = false;
  if (units.length) {
    const eligible = units.map(unit => unit.id);
    const shared = new Map<string, { row: Linked; owners: Map<string, number> }>();
    for (const path of ["entity", "device"] as const) {
      for (const row of linkedRows(tx, eligible, path)) {
        const owners = shared.get(row.registryId)?.owners ?? new Map<string, number>();
        const since = Math.max(row.created, row.changed ?? 0);
        owners.set(row.assetId, Math.min(owners.get(row.assetId) ?? since, since));
        shared.set(row.registryId, { row, owners });
      }
    }
    for (const { row, owners } of shared.values()) {
      const current = reading(row, owners, sampledAtMs, connected);
      if (current === "metadata") {
        awaitingReadings = true;
        continue;
      }
      if (current?.status === "pending") awaitingReadings = true;
      if (current) readings.push(current);
    }
    readings.sort((a, b) => a.address.localeCompare(b.address));
  }
  return { sampledAtMs, awaitingReadings, connected, workerAlive: alive, units, readings };
}
