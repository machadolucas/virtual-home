import "server-only";
import { addressSearch, addressLabel } from "./addressSearch";
import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { normaliseSearchText, searchTerms } from "@/features/search/terms";
import { adoptionIndex, canPairDevice, missingImportDevices, type Adoption } from "./adoption";
import { ignoredImportDevices, importCatalog, importOwners, importReadings, importReviewKey,
  isUnifiOnlyDevice, possibleEquipment, type PossibleEquipment } from "./importReview";
import {
  asset,
  assetHaLink,
  haArea,
  haDevice,
  haEntity,
  haEntityRename,
  haEntityState,
  haFloor,
  location,
  locationMapping,
} from "@/db/schema";

export interface RegistryEntityRow {
  batteryConflict?: boolean;
  registryId: string;
  entityId: string;
  domain: string;
  name: string | null;
  originalName: string | null;
  deviceClass: string | null;
  unitOfMeasurement: string | null;
  entityCategory: string | null;
  disabledBy: string | null;
  hiddenBy: string | null;
  platform: string | null;
  uniqueId: string | null;
  areaId: string | null;
  /** Latest cached state, verbatim. `null` when this entity is not in the state cache. */
  state: string | null;
  stateLastUpdatedMs: number | null;
  /** Liveness from the last full registry snapshot — present for every entity, not just cached ones. */
  liveness: EntityLiveness;
  liveState: string | null;
  /** Equipment already linked to this entity, if any. */
  linkedAssetId: string | null;
  linkedAssetName: string | null;
  linkedAssetIds: string[];
}

export interface RegistryDeviceRow {
  deviceId: string;
  firstSeenMs: number;
  adoption?: Adoption;
  canPair: boolean;
  name: string | null;
  nameByUser: string | null;
  manufacturer: string | null;
  model: string | null;
  swVersion: string | null;
  hwVersion: string | null;
  areaId: string | null;
  areaName: string | null;
  /** `'service'` marks a software device — an integration, not a thing you can touch. */
  entryType: string | null;
  disabledBy: string | null;
  canonicalBatteryEntityId: string | null;
  entityCount: number;
  /** Entities of this device that are not disabled or hidden in Home Assistant. */
  visibleEntityCount: number;
  /** Of the visible ones, how many Home Assistant is actually providing right now. */
  liveEntityCount: number;
  /** Visible entities that are restored, unavailable, unknown or have no state at all. */
  deadEntityCount: number;
  /** True when liveness has never been measured (no snapshot since the columns were added). */
  livenessUnmeasured: boolean;
  linkedAssetId: string | null;
  linkedAssetName: string | null;
  owners: { id: string; name: string; wholeDevice: boolean }[];
  reviewKey: string;
  possible?: PossibleEquipment;
  matchedReading: string | null;
  /** Display hint only, set when one visible reading explains the match on this device. */
  matchedReadingRegistryId: string | null;
  /** The location a confirmed mapping (or a suggestion) puts this device's area in. */
  suggestedLocationId: string | null;
  suggestedLocationName: string | null;
  suggestedLocationSource: "confirmed" | "suggested" | null;
}

export interface RegistryAreaGroup {
  floorId: string | null;
  floorName: string;
  floorLevel: number | null;
  areas: {
    areaId: string | null;
    areaName: string;
    devices: RegistryDeviceRow[];
  }[];
}

export interface RegistryBrowseOptions {
  /** Include entities and devices disabled or hidden in Home Assistant. */
  includeHidden: boolean;
  /** Search the device, its linked equipment and visible readings. */
  query: string;
  /** Do not find a device by the name of a match hidden in another room. */
  destinationId?: string;
  /**
   * Drop devices whose every shown entity is dead — restored, unavailable, unknown or stateless.
   * On by default: a registry of any age accumulates entries whose integration no longer provides
   * them, and they are the bulk of what makes the import list look wrong.
   */
  hideDead?: boolean;
  includeIgnored?: boolean;
}

export interface RegistryBrowseResult {
  groups: RegistryAreaGroup[];
  deviceCount: number;
  /** Devices the filter removed, so the toggle can say what it is hiding. */
  hiddenDeviceCount: number;
  /** Devices removed specifically because nothing they expose is alive. */
  deadDeviceCount: number;
  /**
   * True when no visible entity anywhere has a measured liveness — the state after a registry-only
   * sync, before the first state snapshot. Nothing can be said about what is live, including that
   * everything is.
   */
  livenessUnmeasured: boolean;
  /** True when the registry cache is empty — the worker has never synced. */
  cacheEmpty: boolean;
}

function importVisibility(options: { includeHidden: boolean; includeIgnored?: boolean }) {
  return and(isNull(haEntity.removedAtMs), isNull(haDevice.removedAtMs),
    options.includeHidden ? undefined : and(isNull(haEntity.disabledBy), isNull(haEntity.hiddenBy), isNull(haDevice.disabledBy)),
    options.includeIgnored ? undefined : sql`not exists (select 1 from ha_review r where r.ignored = 1 and
      ((r.kind = 'entity' and r.registry_id = ${haEntity.registryId}) or (r.kind = 'device' and r.registry_id = ${haDevice.deviceId})))`);
}

/** Only search the readings the importer can show. A complete address matches its current owner
 * exactly, so pasting sensor.room cannot suggest sensor.room_2. Different terms may describe the
 * device and one of its readings. Keep the matching text to explain otherwise surprising results. */
function readingMatches(tx: Db, options: RegistryBrowseOptions, terms: string[], address?: string) {
  const grouped = new Map<string, { registryId: string; text: string; label: string }[]>();
  if (!terms.length) return grouped;
  const rows = tx.select({
    deviceId: haDevice.deviceId, registryId: haEntity.registryId, entityId: haEntity.entityId, name: haEntity.name,
    original: haEntity.originalName, friendly: stateAttribute("friendly_name"),
  }).from(haEntity)
    .innerJoin(haDevice, eq(haDevice.deviceId, haEntity.deviceId))
    .leftJoin(haEntityState, and(eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId)))
    .where(and(importVisibility(options), address ? eq(haEntity.entityId, address) : undefined))
    .orderBy(asc(haEntity.entityId)).all();
  for (const row of rows) {
    const names = [row.name, row.friendly, row.original];
    const text = normaliseSearchText([...names, row.entityId].join(" "));
    if (!terms.some(term => text.includes(term))) continue;
    const label = names.find(name => {
      if (!name) return false;
      const folded = normaliseSearchText(name);
      return terms.some(term => folded.includes(term));
    });
    const list = grouped.get(row.deviceId) ?? [];
    list.push({ registryId: row.registryId, text, label: label ? label + " · " + row.entityId : row.entityId });
    grouped.set(row.deviceId, list);
  }
  return grouped;
}

/**
 * Browse the cached registry by HA floor -> area -> device.
 *
 * Browsing uses the local cache so it remains available when the worker loses its connection.
 * The UI distinguishes an empty cache from an empty search result.
 */
export function browseRegistry(
  tx: Db,
  options: RegistryBrowseOptions,
): RegistryBrowseResult {
  const ignoredDevices = ignoredImportDevices(tx);
  const devices = tx
    .select()
    .from(haDevice)
    .where(isNull(haDevice.removedAtMs))
    .orderBy(asc(haDevice.name))
    .all();

  if (devices.length === 0) {
    return {
      groups: [],
      deviceCount: 0,
      hiddenDeviceCount: 0,
      deadDeviceCount: 0,
      livenessUnmeasured: true,
      cacheEmpty: true,
    };
  }

  const areas = tx.select().from(haArea).where(isNull(haArea.removedAtMs)).all();
  const areaById = new Map(areas.map((row) => [row.areaId, row]));
  const floors = tx.select().from(haFloor).where(isNull(haFloor.removedAtMs)).all();
  const floorById = new Map(floors.map((row) => [row.floorId, row]));

  const mappings = readAreaMappings(tx);

  const deviceIds = devices.map((row) => row.deviceId);
  const entityCounts = new Map<
    string,
    { total: number; visible: number; live: number; dead: number; unmeasured: number }
  >();
  const reviewReadings = importReadings(tx, deviceIds);
  for (const [deviceId, rows] of reviewReadings) {
    const current = { total: rows.length, visible: 0, live: 0, dead: 0, unmeasured: 0 };
    for (const row of rows) {
      if (!isVisibleEntity(row)) continue;
      current.visible += 1;
      // Liveness is counted over the *visible* entities only: a disabled or hidden entity being
      // dead says nothing about whether the device is worth importing. Diagnostic readings are
      // visible because useful equipment signals such as battery level commonly use that category.
      const liveness = livenessOf(row);
      if (liveness === null) current.unmeasured += 1;
      else if (liveness === "live") current.live += 1;
      else current.dead += 1;
    }
    entityCounts.set(deviceId, current);
  }

  const linkedByDevice = importOwners(tx);
  const catalog = importCatalog(tx);
  const possibleByDevice = possibleEquipment(tx, catalog);
  const missingDevices = missingImportDevices(tx);
  const adoptionFor = adoptionIndex(tx, catalog, reviewReadings, undefined, missingDevices);
  const typed = searchTerms(options.query);
  const exact = addressSearch(tx, typed);
  const terms = typed.map(term => exact?.typed === term ? exact.address : term);
  const address = terms.find(term => /^[a-z_]+\.[a-z0-9_]+$/.test(term));
  // Resolve former addresses before the indexed lookup. Ambiguous and retired ones have no match.
  const readings = exact && !exact.registryId ? null : readingMatches(tx, options, terms, address);
  const hideDead = options.hideDead !== false;
  let hiddenDeviceCount = 0;
  let deadDeviceCount = 0;
  // Counted over every device in the cache, not just the ones that survive the filters: whether
  // liveness has ever been measured is a fact about the snapshot, not about this search.
  let measuredEntityCount = 0;
  let visibleEntityCount = 0;
  for (const counts of entityCounts.values()) {
    visibleEntityCount += counts.visible;
    measuredEntityCount += counts.live + counts.dead;
  }

  const rows: RegistryDeviceRow[] = [];
  for (const device of devices) {
    if (!options.includeIgnored && ignoredDevices.has(device.deviceId)) continue;
    if (isUnifiOnlyDevice(device, reviewReadings.get(device.deviceId) ?? [])) continue;
    const area = device.areaId === null ? null : (areaById.get(device.areaId) ?? null);
    const counts =
      entityCounts.get(device.deviceId) ??
      { total: 0, visible: 0, live: 0, dead: 0, unmeasured: 0 };

    if (!options.includeHidden && device.disabledBy !== null) {
      hiddenDeviceCount += 1;
      continue;
    }
    if (!options.includeHidden && counts.visible === 0 && counts.total > 0) {
      // Every entity is disabled or hidden: nothing here maps to equipment by default.
      hiddenDeviceCount += 1;
      continue;
    }
    // Nothing this device exposes is alive. Counted separately from the flags above, because the
    // remedy is different: these are stale registry entries to clean up in Home Assistant, or
    // hardware that is currently offline — not entities someone chose to hide.
    if (hideDead && counts.visible > 0 && counts.live === 0 && counts.dead > 0) {
      // Only `deadDeviceCount`. Adding it to `hiddenDeviceCount` too makes the disabled/hidden
      // toggle claim these devices as its own, even though stale registry entries have a different
      // remedy.
      deadDeviceCount += 1;
      continue;
    }

    const owners = linkedByDevice.get(device.deviceId) ?? [];
    const possible = owners.length || ignoredDevices.has(device.deviceId) ? undefined : possibleByDevice.get(device.deviceId);
    let matchedReading: string | null = null;
    let matchedReadingRegistryId: string | null = null;
    if (terms.length) {
      if (!readings || (exact && !readings.has(device.deviceId))) continue;
      const fields = [device.nameByUser, device.name, device.manufacturer, device.model, area?.name ?? null];
      // An unknown address must not match a prefix in an equipment name. A known address
      // still has to match a visible reading, even if a linked unit has that exact name.
      if (!address || exact) fields.push(...owners.map(owner => owner.name));
      if (!address && possible && (!options.destinationId || options.destinationId === possible.roomId)) fields.push(possible.name);
      // Each term missing from the device must occur on the same visible reading.
      const deviceText = normaliseSearchText(fields.join(" "));
      const missing = terms.filter(term => !deviceText.includes(term));
      if (exact || missing.length) {
        const matches = readings.get(device.deviceId)?.filter(row => missing.every(term => row.text.includes(term))) ?? [];
        // An address identifies the registry entry even when other terms match several names.
        // For a broad text search the first label is only an example.
        const match = exact ? matches.find(row => row.registryId === exact.registryId) : matches[0];
        if (!match) continue;
        matchedReading = exact && exact.address !== exact.typed ? addressLabel(exact) : match.label;
        if (exact || matches.length === 1) matchedReadingRegistryId = match.registryId;
      }
    }

    const mapping = device.areaId === null ? undefined : mappings.get(device.areaId);
    const adoption = owners.length || ignoredDevices.has(device.deviceId) ? undefined : adoptionFor(device.deviceId, possible);

    rows.push({
      deviceId: device.deviceId,
      firstSeenMs: device.firstSeenMs,
      canPair: canPairDevice(device, reviewReadings, linkedByDevice, ignoredDevices, missingDevices),
      ...(adoption && { adoption }),
      name: device.name,
      nameByUser: device.nameByUser,
      manufacturer: device.manufacturer,
      model: device.model,
      swVersion: device.swVersion,
      hwVersion: device.hwVersion,
      areaId: device.areaId,
      areaName: area?.name ?? null,
      entryType: device.entryType,
      disabledBy: device.disabledBy,
      canonicalBatteryEntityId: device.canonicalBatteryEntityId,
      entityCount: counts.total,
      visibleEntityCount: counts.visible,
      liveEntityCount: counts.live,
      deadEntityCount: counts.dead,
      livenessUnmeasured: counts.visible > 0 && counts.unmeasured === counts.visible,
      linkedAssetId: owners[0]?.id ?? null,
      linkedAssetName: owners.map(owner => owner.name).join(", ") || null,
      owners, possible, reviewKey: importReviewKey(device, owners, reviewReadings, possible),
      matchedReading, matchedReadingRegistryId,
      suggestedLocationId: mapping?.locationId ?? null,
      suggestedLocationName: mapping?.locationName ?? null,
      suggestedLocationSource: mapping?.source ?? null,
    });
  }

  // floor -> area -> devices
  const groups = new Map<string, RegistryAreaGroup>();
  for (const row of rows) {
    const area = row.areaId === null ? null : (areaById.get(row.areaId) ?? null);
    const floor = area?.floorId == null ? null : (floorById.get(area.floorId) ?? null);
    const floorKey = floor?.floorId ?? "";
    const group = groups.get(floorKey) ?? {
      floorId: floor?.floorId ?? null,
      floorName: floor?.name ?? "No floor",
      floorLevel: floor?.level ?? null,
      areas: [],
    };
    const areaKey = row.areaId ?? "";
    let areaGroup = group.areas.find((entry) => (entry.areaId ?? "") === areaKey);
    if (!areaGroup) {
      areaGroup = { areaId: row.areaId, areaName: area?.name ?? "No area", devices: [] };
      group.areas.push(areaGroup);
    }
    areaGroup.devices.push(row);
    groups.set(floorKey, group);
  }

  const ordered = [...groups.values()].sort((a, b) => {
    if (a.floorId === null) return 1;
    if (b.floorId === null) return -1;
    if (a.floorLevel !== b.floorLevel) return (a.floorLevel ?? 0) - (b.floorLevel ?? 0);
    return a.floorName.localeCompare(b.floorName);
  });
  for (const group of ordered) {
    group.areas.sort((a, b) => {
      if (a.areaId === null) return 1;
      if (b.areaId === null) return -1;
      return a.areaName.localeCompare(b.areaName);
    });
  }

  return {
    groups: ordered,
    deviceCount: rows.length,
    hiddenDeviceCount,
    deadDeviceCount,
    livenessUnmeasured: visibleEntityCount > 0 && measuredEntityCount === 0,
    cacheEmpty: false,
  };
}

/**
 * Is a registry entity actually being provided right now?
 *
 * `restored` is HA's own marker for "the entry is in the registry but the integration is not
 * providing it" — the classic leftover after a device is removed or re-paired. `unavailable` and
 * `unknown` are the absence of a reading (hard rule 8), and an entity with no state object at all
 * is in the same boat. None of them is reinterpreted; they are reported.
 *
 * `null` means "not measured yet": no snapshot has run since the columns were added, so the
 * browser must not claim the thing is dead.
 */
export type EntityLiveness = "live" | "restored" | "unavailable" | "unknown" | "no_state" | null;

export function livenessOf(row: {
  liveState: string | null;
  liveRestored: boolean | null;
  liveAtMs: number | null;
}): EntityLiveness {
  if (row.liveAtMs === null) return null;
  if (row.liveRestored === true) return "restored";
  if (row.liveState === null) return "no_state";
  if (row.liveState === "unavailable") return "unavailable";
  if (row.liveState === "unknown") return "unknown";
  return "live";
}

/** Everything except a confirmed `live` (and except "not measured", which is not a claim). */
export function isDeadLiveness(liveness: EntityLiveness): boolean {
  return liveness !== null && liveness !== "live";
}

function isVisibleEntity(row: {
  disabledBy: string | null;
  hiddenBy: string | null;
}): boolean {
  return row.disabledBy === null && row.hiddenBy === null;
}

/**
 * The entities of one device, for the "which entities do I link, and as what" step.
 *
 * The state is joined in because it is the only way a person can tell `sensor.temperature_2` from
 * `sensor.temperature_3`, and it is shown verbatim — `unavailable` stays `unavailable`.
 */
export function readDeviceEntities(
  tx: Db,
  deviceId: string,
  options: { includeHidden: boolean; includeIgnored?: boolean },
): RegistryEntityRow[] {
  return readEntitiesByDevice(tx, [deviceId], options).get(deviceId) ?? [];
}

/** Fetch all visible device readings and their links in one batch during an import search. */
export function readEntitiesByDevice(
  tx: Db,
  deviceIds: string[],
  options: { includeHidden: boolean; includeIgnored?: boolean },
): Map<string, RegistryEntityRow[]> {
  const grouped = new Map<string, RegistryEntityRow[]>();
  if (!deviceIds.length) return grouped;
  const rows = tx
    .select({
      deviceId: haDevice.deviceId,
      registryId: haEntity.registryId,
      entityId: haEntity.entityId,
      domain: haEntity.domain,
      name: entityDisplayName(),
      originalName: haEntity.originalName,
      ...batteryReadingMetadata(),
      entityCategory: haEntity.entityCategory,
      disabledBy: haEntity.disabledBy,
      hiddenBy: haEntity.hiddenBy,
      platform: haEntity.platform,
      uniqueId: haEntity.uniqueId,
      areaId: haEntity.areaId,
      state: haEntityState.state,
      stateLastUpdatedMs: haEntityState.lastUpdatedMs,
      liveState: haEntity.liveState,
      liveRestored: haEntity.liveRestored,
      liveAtMs: haEntity.liveAtMs,
    })
    .from(haEntity)
    .innerJoin(haDevice, eq(haDevice.deviceId, haEntity.deviceId))
    .leftJoin(haEntityState, and(eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId)))
    .where(and(inArray(haEntity.deviceId, deviceIds), importVisibility(options)))
    .orderBy(asc(haEntity.domain), asc(haEntity.entityId))
    .all();

  const registryIds = rows.map((row) => row.registryId);
  const linked = new Map<string, { id: string; name: string }[]>();
  if (registryIds.length > 0) {
    for (const row of tx
      .select({
        registryId: assetHaLink.haEntityRegistryId,
        id: asset.id,
        name: asset.name,
      })
      .from(assetHaLink)
      .innerJoin(asset, eq(asset.id, assetHaLink.assetId))
      .where(and(inArray(assetHaLink.haEntityRegistryId, registryIds), inArray(assetHaLink.linkState, ["active", "renamed"])))
      .orderBy(asc(asset.name), asc(asset.id))
      .all()) {
      if (row.registryId === null) continue;
      const users = linked.get(row.registryId) ?? [];
      users.push(row);
      linked.set(row.registryId, users);
    }
  }

  for (const { deviceId, batteryConflict, ...row } of rows) {
    const owners = linked.get(row.registryId) ?? [];
    const items = grouped.get(deviceId) ?? [];
    items.push({
      ...row,
      ...(batteryConflict ? { batteryConflict: true } : {}),
      liveness: livenessOf(row),
      linkedAssetId: owners[0]?.id ?? null,
      linkedAssetName: owners.map(owner => owner.name).join(", ") || null,
      linkedAssetIds: owners.map(owner => owner.id),
    });
    grouped.set(deviceId, items);
  }
  return grouped;
}

export function readDevice(tx: Db, deviceId: string) {
  return (
    tx
      .select({
        deviceId: haDevice.deviceId,
        name: haDevice.name,
        nameByUser: haDevice.nameByUser,
        manufacturer: haDevice.manufacturer,
        model: haDevice.model,
        swVersion: haDevice.swVersion,
        hwVersion: haDevice.hwVersion,
        areaId: haDevice.areaId,
        areaName: haArea.name,
        entryType: haDevice.entryType,
        disabledBy: haDevice.disabledBy,
        canonicalBatteryEntityId: haDevice.canonicalBatteryEntityId,
        removedAtMs: haDevice.removedAtMs,
      })
      .from(haDevice)
      .leftJoin(haArea, eq(haArea.areaId, haDevice.areaId))
      .where(eq(haDevice.deviceId, deviceId))
      .get() ?? null
  );
}

/** `area_id` -> the location it maps to, confirmed first. */
export function readAreaMappings(
  tx: Db,
): Map<
  string,
  { locationId: string; locationName: string; source: "confirmed" | "suggested" }
> {
  const out = new Map<
    string,
    { locationId: string; locationName: string; source: "confirmed" | "suggested" }
  >();
  for (const row of tx
    .select({
      haId: locationMapping.haId,
      source: locationMapping.source,
      locationId: location.id,
      locationName: location.name,
    })
    .from(locationMapping)
    .innerJoin(location, eq(location.id, locationMapping.locationId))
    .where(
      and(
        eq(locationMapping.haKind, "area"),
        inArray(locationMapping.source, ["confirmed", "suggested"]),
      ),
    )
    .all()) {
    const existing = out.get(row.haId);
    if (existing?.source === "confirmed") continue;
    out.set(row.haId, {
      locationId: row.locationId,
      locationName: row.locationName,
      source: row.source === "confirmed" ? "confirmed" : "suggested",
    });
  }
  return out;
}

/** Devices the `mobile_app` integration registered — the notify-service candidates. */
export function readMobileAppDevices(
  tx: Db,
): { deviceId: string; displayName: string; model: string | null }[] {
  const deviceIds = tx
    .selectDistinct({ deviceId: haEntity.deviceId })
    .from(haEntity)
    .where(and(eq(haEntity.platform, "mobile_app"), isNull(haEntity.removedAtMs)))
    .all()
    .map((row) => row.deviceId)
    .filter((value): value is string => value !== null);

  if (deviceIds.length === 0) return [];

  return tx
    .select({
      deviceId: haDevice.deviceId,
      name: haDevice.name,
      nameByUser: haDevice.nameByUser,
      model: haDevice.model,
    })
    .from(haDevice)
    .where(and(inArray(haDevice.deviceId, deviceIds), isNull(haDevice.removedAtMs)))
    .orderBy(asc(haDevice.name))
    .all()
    .map((row) => ({
      deviceId: row.deviceId,
      displayName: row.nameByUser ?? row.name ?? row.deviceId,
      model: row.model,
    }));
}

/** How many cached devices sit in each HA area — the "is this worth mapping" signal. */
export function deviceCountsByArea(tx: Db): Map<string, number> {
  return new Map(
    tx
      .select({ areaId: haDevice.areaId, n: sql<number>`count(*)` })
      .from(haDevice)
      .where(isNull(haDevice.removedAtMs))
      .groupBy(haDevice.areaId)
      .all()
      .flatMap((row) => (row.areaId === null ? [] : [[row.areaId, row.n] as const])),
  );
}

export function stateAttribute(key: "friendly_name" | "device_class" | "unit_of_measurement") {
  return sql<string | null>`case when json_valid(${haEntityState.attributesJson}) then nullif(trim(json_extract(${haEntityState.attributesJson}, ${"$." + key})), '') end`;
}

/** Use only alongside a state join on both registry ID and current entity address. */
export function readingMetadata() {
  const deviceClass = sql<string | null>`coalesce(${haEntity.deviceClass}, ${haEntity.originalDeviceClass}, ${stateAttribute("device_class")})`;
  const unitOfMeasurement = sql<string | null>`coalesce(${haEntity.unitOfMeasurement}, ${stateAttribute("unit_of_measurement")})`;
  return { deviceClass, unitOfMeasurement };
}

/** A registry value can lag behind a change in the current measurement. Keep the
 * normal fallback for absent fields, but flag an explicit contradiction. As with
 * readingMetadata, join the state by both registry ID and current address. */
export function batteryReadingMetadata() {
  const batteryConflict = sql`case
    when coalesce(${haEntity.deviceClass}, ${haEntity.originalDeviceClass}) = 'battery'
      and ${stateAttribute("device_class")} <> 'battery' then 1
    when ${haEntity.unitOfMeasurement} = '%' and ${stateAttribute("unit_of_measurement")} <> '%' then 1
    else 0 end`.mapWith(Boolean);
  return { ...readingMetadata(), batteryConflict };
}

/** Display text only. Links and writes always carry the stable entity registry ID. */
export function entityDisplayName() {
  return sql<string | null>`coalesce(nullif(trim(${haEntity.name}), ''), nullif(trim(${stateAttribute("friendly_name")}), ''), nullif(trim(${haEntity.originalName}), ''))`;
}

export interface LinkableEntity {
  batteryConflict?: boolean;
  registryId: string;
  entityId: string;
  name: string;
  domain: string;
  canonicalBattery: boolean;
  deviceClass: string | null;
  unitOfMeasurement: string | null;
  deviceName: string | null;
  areaName: string | null;
  state: string | null;
  linkedAssetName: string | null;
  belongsToDevice: boolean;
  previousAddress?: string;
}

/**
 * Registry entities a person could sensibly link to a piece of equipment. Diagnostic entities are
 * included because Home Assistant categorises useful readings such as battery level as diagnostic.
 *
 * Search the eligible registry before paginating. A stable device association ranks first.
 */
export function listLinkableEntities(
  tx: Db,
  options: {
    limit?: number; offset?: number; query?: string; includeHidden?: boolean;
    assetId?: string; canonicalOnly?: boolean;
  } = {},
): { entities: LinkableEntity[]; truncated: boolean } {
  const limit = options.limit ?? 500;
  const name = entityDisplayName();
  const { deviceClass, unitOfMeasurement: unit, batteryConflict } = batteryReadingMetadata();
  const terms = [...new Set(searchTerms(options.query ?? ""))];
  const exact = addressSearch(tx, terms);
  const searchable = sql`vh_search_text(concat_ws(' ', ${haEntity.name}, ${stateAttribute("friendly_name")}, ${haEntity.originalName}, ${haEntity.entityId}, ${haEntity.registryId},
    ${haDevice.nameByUser}, ${haDevice.name}, ${haDevice.manufacturer}, ${haDevice.model}, ${haArea.name}, ${deviceClass}, ${haEntity.domain}, ${unit}))`;
  const deviceIds = options.assetId === undefined ? [] : tx.select({
    deviceId: sql<string | null>`coalesce(${assetHaLink.haDeviceId}, ${haEntity.deviceId})`,
  }).from(assetHaLink).leftJoin(haEntity, eq(haEntity.registryId, assetHaLink.haEntityRegistryId))
    .where(and(eq(assetHaLink.assetId, options.assetId), inArray(assetHaLink.linkState, ["active", "renamed"])))
    .all().flatMap((row) => row.deviceId === null ? [] : [row.deviceId]);
  const preferred = deviceIds.length === 0 ? asc(haEntity.entityId) : sql`case when ${inArray(haEntity.deviceId, deviceIds)} then 0 else 1 end`;

  const rows = tx
    .select({
      registryId: haEntity.registryId,
      deviceId: haEntity.deviceId,
      entityId: haEntity.entityId,
      domain: haEntity.domain,
      name, deviceClass, unitOfMeasurement: unit, batteryConflict,
      canonicalBatteryId: haDevice.canonicalBatteryEntityId,
      disabledBy: haEntity.disabledBy,
      hiddenBy: haEntity.hiddenBy,
      deviceName: haDevice.name,
      deviceNameByUser: haDevice.nameByUser,
      areaName: haArea.name,
      state: haEntityState.state,
    })
    .from(haEntity)
    .leftJoin(haDevice, eq(haDevice.deviceId, haEntity.deviceId))
    .leftJoin(haArea, eq(haArea.areaId, sql`coalesce(${haEntity.areaId}, ${haDevice.areaId})`))
    .leftJoin(haEntityState, and(eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId)))
    .where(
      and(
        isNull(haEntity.removedAtMs), isNull(haDevice.removedAtMs),
        // The worker watches this registry identity, even when the latest value is unavailable.
        options.canonicalOnly ? eq(haEntity.registryId, haDevice.canonicalBatteryEntityId) : undefined,
        ...terms.map(term => exact?.typed === term
          ? sql`${haEntity.registryId} = ${exact.registryId}` : sql`instr(${searchable}, ${term}) > 0`),
        options.includeHidden
          ? undefined
          : and(
              isNull(haDevice.disabledBy),
              isNull(haEntity.disabledBy),
              isNull(haEntity.hiddenBy),
            ),
      ),
    )
    .orderBy(preferred, asc(haEntity.entityId), asc(haEntity.registryId))
    .limit(limit + 1).offset(options.offset ?? 0)
    .all();

  if (!rows.length) return { entities: [], truncated: false };
  const linked = new Map<string, string[]>();
  for (const row of tx
    .select({ registryId: assetHaLink.haEntityRegistryId, assetId: asset.id, name: asset.name })
    .from(assetHaLink)
    .innerJoin(asset, eq(asset.id, assetHaLink.assetId))
    .where(and(inArray(assetHaLink.linkState, ["active", "renamed"]), inArray(assetHaLink.haEntityRegistryId, rows.map(row => row.registryId))))
    .orderBy(asc(asset.name), asc(asset.id))
    .all()) {
    // The equipment picker already labels links to the current unit. The rule picker has
    // no destination and needs all owners. Keep distinct units even if names coincide.
    if (row.registryId === null || row.assetId === options.assetId) continue;
    const names = linked.get(row.registryId) ?? [];
    names.push(row.name);
    linked.set(row.registryId, names);
  }

  const truncated = rows.length > limit;
  return {
    truncated,
    entities: rows.slice(0, limit).map((row) => ({
      registryId: row.registryId, name: row.name ?? row.entityId, canonicalBattery: row.registryId === row.canonicalBatteryId,
      ...(row.batteryConflict ? { batteryConflict: true } : {}),
      ...(exact && exact.address !== exact.typed ? { previousAddress: exact.typed } : {}),
      belongsToDevice: row.deviceId !== null && deviceIds.includes(row.deviceId),
      entityId: row.entityId,
      domain: row.domain,
      deviceClass: row.deviceClass,
      unitOfMeasurement: row.unitOfMeasurement,
      deviceName: row.deviceNameByUser ?? row.deviceName,
      areaName: row.areaName,
      state: row.state,
      linkedAssetName: linked.get(row.registryId)?.join(", ") ?? null,
    })),
  };
}

/** Read the change log when someone opens the Home Assistant history. */
export function readNameChanges(db: Db, requestedPage: number) {
  const size = 25;
  const total = db.select({ n: count() }).from(haEntityRename).get()?.n ?? 0;
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(requestedPage, pages);
  const changes = db.select({
    id: haEntityRename.id, previous: haEntityRename.oldEntityId,
    current: haEntityRename.newEntityId, atMs: haEntityRename.detectedAtMs,
  }).from(haEntityRename).orderBy(desc(haEntityRename.detectedAtMs), desc(haEntityRename.id))
    .limit(size).offset((page - 1) * size).all();
  return { changes, total, page, pages };
}
