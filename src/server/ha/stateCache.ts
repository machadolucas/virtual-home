/**
 * The latest-state cache: `ha_entity_state`.
 *
 * Design: `docs/design-notes/domain-scheduling-inventory.md` §7.1 ("identities only — no telemetry
 * history"). HA already stores history; copying it here would make the database grow at HA's event
 * rate for no benefit. We keep exactly one row per entity we care about, with only the attributes
 * the UI reads.
 *
 * "Care about" is `interestingEntityIds()`: entities an asset links to, the canonical battery
 * entity of every device, and entities an enabled condition rule watches. The household instance
 * has ~3300 entities and a handful of links, so this filter is the difference between a 40-row
 * table and a 3300-row one — and between one outbox row per real change and one per HA event.
 *
 * States are stored **verbatim**, `unknown`/`unavailable` included (CLAUDE.md rule 8): they are
 * the absence of a reading, not a value. Interpretation belongs to `classifyBatteryReading`.
 */
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { writeTx, type Db, type DbHandle } from "@/db/client";
import { assetHaLink } from "@/db/schema/assets";
import { haDevice, haEntity, haEntityState } from "@/db/schema/ha";
import { conditionRule } from "@/db/schema/ha";
import { normalizeState, type NormalizedState } from "@/worker/ha/registry";
import type { HaState, HaStateChangedData } from "@/worker/ha/protocol";
import { ventilationEntities } from "./ventilationFeedback";

/**
 * The only attributes we persist. `battery_level` / `battery` / `battery_type` are here because
 * `src/house/store/haSse.ts` renders them straight onto the 3D markers; everything else HA sends
 * (and some entities send kilobytes) is dropped.
 */
export const KEPT_ATTRIBUTES: readonly string[] = [
  "friendly_name",
  "unit_of_measurement",
  "restored",
  "device_class",
  "battery_level",
  "battery",
  "battery_type",
  "current_temperature",
  "temperature",
  "target_temp_low",
  "target_temp_high",
  "temperature_unit",
  "hvac_action",
  "fan_mode",
  "brightness",
  "color_mode",
  "rgb_color",
  "hs_color",
  "xy_color",
  "color_temp_kelvin",
  "color_temp_mireds",
  "color_temp",
  "supported_color_modes",
  "min_color_temp_kelvin",
  "max_color_temp_kelvin",
];

/** What the controls of these kinds need besides. Kept per kind, so nothing else grows. */
const CONTROL_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  climate: ["hvac_modes", "min_temp", "max_temp", "target_temp_step", "supported_features"],
  fan: ["percentage", "percentage_step", "supported_features"],
  vacuum: ["supported_features"],
};

/** Link states that still mean "this link points at something real". */
const LIVE_LINK_STATES = ["active", "renamed"] as const;

export interface HaStateRecord {
  entityId: string;
  registryId: string | null;
  state: string;
  attributes: Record<string, unknown>;
  lastChangedMs: number;
  lastUpdatedMs: number;
  lastReportedMs: number | null;
  observedAtMs: number;
  /** Present on an incoming state when its update time had to be supplied by the cache. */
  observedTimestampOnly?: true;
}

export interface ApplyStatesOptions {
  /** Default true. `false` is only for a deliberate full-instance dump. */
  onlyInteresting?: boolean;
}

export interface StateChangeOutcome {
  entityId: string;
  interesting: boolean;
  /** Null when the entity was removed (`new_state === null`) or the change was skipped. */
  record: HaStateRecord | null;
  removed: boolean;
  removedRegistryId?: string | null;
}

/* --------------------------------------------------------------- selections */

/** Entity ids an asset links to directly, or through a device-level link. */
function linkedEntityIds(tx: Db): string[] {
  const direct = tx
    .select({ entityId: haEntity.entityId })
    .from(assetHaLink)
    .innerJoin(haEntity, eq(haEntity.registryId, assetHaLink.haEntityRegistryId))
    .where(
      and(
        isNotNull(assetHaLink.haEntityRegistryId),
        inArray(assetHaLink.linkState, [...LIVE_LINK_STATES]),
        isNull(haEntity.removedAtMs),
      ),
    )
    .all();

  // A device-level link means "this asset *is* that device", so all of its entities are in scope.
  const viaDevice = tx
    .select({ entityId: haEntity.entityId })
    .from(assetHaLink)
    .innerJoin(haEntity, eq(haEntity.deviceId, assetHaLink.haDeviceId))
    .where(
      and(
        isNotNull(assetHaLink.haDeviceId),
        inArray(assetHaLink.linkState, [...LIVE_LINK_STATES]),
        isNull(haEntity.removedAtMs),
      ),
    )
    .all();

  return [...direct, ...viaDevice].map((row) => row.entityId);
}

function canonicalBatteryEntityIds(tx: Db): string[] {
  return tx
    .select({ entityId: haEntity.entityId })
    .from(haDevice)
    .innerJoin(haEntity, eq(haEntity.registryId, haDevice.canonicalBatteryEntityId))
    .where(and(isNotNull(haDevice.canonicalBatteryEntityId), isNull(haEntity.removedAtMs)))
    .all()
    .map((row) => row.entityId);
}

function conditionRuleEntityIds(tx: Db): string[] {
  return tx
    .select({ entityId: haEntity.entityId })
    .from(conditionRule)
    .innerJoin(haEntity, eq(haEntity.registryId, conditionRule.haEntityRegistryId))
    .where(
      and(
        isNotNull(conditionRule.haEntityRegistryId),
        eq(conditionRule.enabled, true),
        isNull(haEntity.removedAtMs),
      ),
    )
    .all()
    .map((row) => row.entityId);
}

/** Outdoor readings are a small, opt-in viewer source set and must stay live before selection. */
function environmentalEntityIds(tx: Db): string[] {
  const effectiveDeviceClass = sql<string | null>`coalesce(
    ${haEntity.deviceClass},
    ${haEntity.originalDeviceClass},
    json_extract(${haEntityState.attributesJson}, '$.device_class')
  )`;
  const effectiveUnit = sql<string | null>`coalesce(
    ${haEntity.unitOfMeasurement},
    json_extract(${haEntityState.attributesJson}, '$.unit_of_measurement')
  )`;

  return tx
    .select({ entityId: haEntity.entityId })
    .from(haEntity)
    .leftJoin(haEntityState, and(eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId)))
    .leftJoin(haDevice, eq(haDevice.deviceId, haEntity.deviceId))
    .where(
      and(
        isNull(haEntity.removedAtMs),
        isNull(haEntity.disabledBy),
        isNull(haEntity.hiddenBy),
        isNull(haDevice.removedAtMs),
        isNull(haDevice.disabledBy),
        sql`((lower(trim(${effectiveDeviceClass})) = 'illuminance' AND (${effectiveUnit} IS NULL OR lower(trim(${effectiveUnit})) IN ('lx', 'lux', 'klx', 'klux'))) OR ${haEntity.domain} = 'weather')`,
      ),
    )
    .all()
    .map((row) => row.entityId);
}

interface EnvironmentalRegistryMeta {
  domain: string;
  deviceClass: string | null;
  originalDeviceClass: string | null;
  unit: string | null;
}

/** Enabled registry rows that may become environmental sources based on live state attributes. */
function environmentalRegistryMeta(tx: Db): Map<string, EnvironmentalRegistryMeta> {
  const rows = tx
    .select({
      entityId: haEntity.entityId,
      domain: haEntity.domain,
      deviceClass: haEntity.deviceClass,
      originalDeviceClass: haEntity.originalDeviceClass,
      unit: haEntity.unitOfMeasurement,
    })
    .from(haEntity)
    .leftJoin(haDevice, eq(haDevice.deviceId, haEntity.deviceId))
    .where(
      and(
        isNull(haEntity.removedAtMs),
        isNull(haEntity.disabledBy),
        isNull(haEntity.hiddenBy),
        isNull(haDevice.removedAtMs),
        isNull(haDevice.disabledBy),
      ),
    )
    .all();
  return new Map(rows.map(({ entityId, ...meta }) => [entityId, meta]));
}

function isEnvironmentalState(
  meta: EnvironmentalRegistryMeta | undefined,
  state: NormalizedState,
): boolean {
  if (!meta) return false;
  if (meta.domain === "weather") return true;
  const attrClass = state.attributes["device_class"];
  const deviceClass =
    meta.deviceClass ??
    meta.originalDeviceClass ??
    (typeof attrClass === "string" ? attrClass : null);
  if (deviceClass?.trim().toLowerCase() !== "illuminance") return false;
  const attrUnit = state.attributes["unit_of_measurement"];
  const unit = meta.unit ?? (typeof attrUnit === "string" ? attrUnit : null);
  return unit === null || ["lx", "lux", "klx", "klux"].includes(unit.trim().toLowerCase());
}

function normalizedState(state: HaState | NormalizedState): NormalizedState {
  return typeof (state as NormalizedState).entityId === "string"
    ? (state as NormalizedState)
    : normalizeState(state as HaState);
}

/**
 * Every entity whose state we persist and publish: linked (directly or via a device link),
 * canonical battery, or watched by an enabled condition rule.
 */
export function interestingEntityIds(tx: Db): Set<string> {
  return new Set([
    ...linkedEntityIds(tx),
    ...canonicalBatteryEntityIds(tx),
    ...conditionRuleEntityIds(tx),
    ...environmentalEntityIds(tx),
    ...ventilationEntities(tx).map(({ entityId }) => entityId),
  ]);
}

/**
 * The live interesting set plus environmental sensors identified only by state attributes.
 * HA commonly omits measurement metadata from the entity-registry list, so a fresh snapshot or
 * the first event from a newly added sensor must be allowed to bootstrap its own cached state.
 */
export function interestingEntityIdsForStates(
  tx: Db,
  states: readonly (HaState | NormalizedState)[],
): Set<string> {
  const wanted = interestingEntityIds(tx);
  if (states.length === 0) return wanted;
  const meta = environmentalRegistryMeta(tx);
  for (const state of states) {
    const normalized = normalizedState(state);
    if (isEnvironmentalState(meta.get(normalized.entityId), normalized)) {
      wanted.add(normalized.entityId);
    }
  }
  return wanted;
}

/**
 * The subset a fresh page load needs in order to render: linked entities and canonical battery
 * entities. Condition-rule entities are engine inputs, not markers, so they stay out of the
 * `hello` frame.
 */
export function renderableEntityIds(tx: Db): Set<string> {
  return new Set([
    ...linkedEntityIds(tx),
    ...canonicalBatteryEntityIds(tx),
    ...environmentalEntityIds(tx),
    ...ventilationEntities(tx).map(({ entityId }) => entityId),
  ]);
}

/* ------------------------------------------------------------------- writes */

function pickAttributes(entityId: string, attributes: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const domain = entityId.slice(0, entityId.indexOf("."));
  for (const key of [...KEPT_ATTRIBUTES, ...(CONTROL_ATTRIBUTES[domain] ?? [])]) {
    const value = attributes[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

/** entity_id -> registry_id for the live registry rows. One query, used for the FK column. */
function registryIdByEntityId(tx: Db): Map<string, string> {
  const rows = tx
    .select({ entityId: haEntity.entityId, registryId: haEntity.registryId })
    .from(haEntity)
    .where(isNull(haEntity.removedAtMs))
    .all();
  return new Map(rows.map((row) => [row.entityId, row.registryId]));
}

function toRecord(
  normalized: NormalizedState,
  registryId: string | null,
  nowMs: number,
): HaStateRecord {
  return {
    entityId: normalized.entityId,
    registryId,
    state: normalized.raw,
    attributes: pickAttributes(normalized.entityId, normalized.attributes),
    // HA omits the timestamps on synthetic states; "when we saw it" is the honest fallback.
    lastChangedMs: normalized.lastChangedMs ?? nowMs,
    lastUpdatedMs: normalized.lastUpdatedMs ?? normalized.lastChangedMs ?? nowMs,
    ...(normalized.lastUpdatedMs === null && normalized.lastChangedMs === null
      ? { observedTimestampOnly: true as const }
      : {}),
    lastReportedMs: normalized.lastReportedMs,
    observedAtMs: nowMs,
  };
}

function upsert(tx: Db, record: HaStateRecord): boolean {
  const values = {
    entityId: record.entityId,
    registryId: record.registryId,
    state: record.state,
    attributesJson:
      Object.keys(record.attributes).length === 0 ? null : JSON.stringify(record.attributes),
    lastChangedMs: record.lastChangedMs,
    lastUpdatedMs: record.lastUpdatedMs,
    lastReportedMs: record.lastReportedMs,
    observedAtMs: record.observedAtMs,
  };
  const result = tx.insert(haEntityState)
    .values(values)
    .onConflictDoUpdate({
      target: haEntityState.entityId,
      set: values,
      setWhere: sql`${haEntityState.registryId} IS NOT ${record.registryId} OR coalesce(${haEntityState.lastReportedMs}, ${haEntityState.lastUpdatedMs}) <= ${record.lastReportedMs ?? record.lastUpdatedMs}`,
    })
    .run();
  return result.changes > 0;
}

/** `applyStates` inside the caller's transaction. Returns the rows actually written. */
export function applyStatesTx(
  tx: Db,
  states: readonly (HaState | NormalizedState)[],
  nowMs: number,
  options: ApplyStatesOptions = {},
): HaStateRecord[] {
  const onlyInteresting = options.onlyInteresting ?? true;
  const normalized = states.map(normalizedState);
  const wanted = onlyInteresting ? interestingEntityIdsForStates(tx, normalized) : null;
  const registryIds = registryIdByEntityId(tx);

  const written: HaStateRecord[] = [];
  for (const state of normalized) {
    if (wanted && !wanted.has(state.entityId)) continue;
    const record = toRecord(state, registryIds.get(state.entityId) ?? null, nowMs);
    if (upsert(tx, record)) written.push(record);
  }
  return written;
}

/**
 * Persist a batch of states (a reconnect snapshot, typically). Returns the rows written — i.e.
 * the interesting ones, unless `onlyInteresting: false`.
 */
export function applyStates(
  handle: DbHandle,
  states: readonly (HaState | NormalizedState)[],
  nowMs: number,
  options: ApplyStatesOptions = {},
): HaStateRecord[] {
  if (states.length === 0) return [];
  return writeTx(handle.db, (tx) => applyStatesTx(tx, states, nowMs, options));
}

/** `applyStateChanged` inside the caller's transaction, with the detail the bridge needs. */
export function applyStateChangedTx(
  tx: Db,
  event: HaStateChangedData,
  nowMs: number,
  wanted?: ReadonlySet<string>,
): StateChangeOutcome {
  const entityId = event.entity_id;
  const next = event.new_state ?? null;
  const normalized = next === null ? null : normalizeState(next);
  const interesting = (wanted ?? interestingEntityIdsForStates(tx, normalized ? [normalized] : []))
    .has(entityId);
  if (normalized === null) {
    // The registry link may already have disappeared. A previously shared reading still needs
    // to be withdrawn from open viewers, using the identity stored with that reading.
    const old = event.old_state ? normalizeState(event.old_state) : null;
    const through = old?.lastReportedMs ?? old?.lastUpdatedMs;
    const removed = tx.delete(haEntityState).where(and(
      eq(haEntityState.entityId, entityId),
      through == null ? undefined : sql`coalesce(${haEntityState.lastReportedMs}, ${haEntityState.lastUpdatedMs}) <= ${through}`,
    )).returning({ registryId: haEntityState.registryId }).get();
    return { entityId, interesting: interesting || Boolean(removed), record: null, removed: Boolean(removed), removedRegistryId: removed?.registryId };
  }
  if (!interesting) return { entityId, interesting: false, record: null, removed: false };

  const registryId =
    tx
      .select({ registryId: haEntity.registryId })
      .from(haEntity)
      .where(and(eq(haEntity.entityId, entityId), isNull(haEntity.removedAtMs)))
      .get()?.registryId ?? null;

  const record = toRecord(normalized, registryId, nowMs);
  return { entityId, interesting: true, record: upsert(tx, record) ? record : null, removed: false };
}

/**
 * Apply one `state_changed` event. Returns whether the entity was interesting — an uninteresting
 * event is not persisted and not published, which is how a 3300-entity instance stays quiet.
 */
export function applyStateChanged(
  handle: DbHandle,
  event: HaStateChangedData,
  nowMs: number,
): boolean {
  return writeTx(handle.db, (tx) => applyStateChangedTx(tx, event, nowMs).interesting);
}

/* -------------------------------------------------------------------- reads */

/** Cached states, all of them or just `entityIds`. */
export function readSnapshot(tx: Db, entityIds?: Iterable<string>): HaStateRecord[] {
  const ids = entityIds === undefined ? null : [...entityIds];
  if (ids !== null && ids.length === 0) return [];

  const rows = ids === null
    ? tx.select().from(haEntityState).orderBy(haEntityState.entityId).all()
    : tx
        .select()
        .from(haEntityState)
        .where(inArray(haEntityState.entityId, ids))
        .orderBy(haEntityState.entityId)
        .all();

  return rows.map((row) => ({
    entityId: row.entityId,
    registryId: row.registryId,
    state: row.state,
    attributes: parseAttributes(row.attributesJson),
    lastChangedMs: row.lastChangedMs,
    lastUpdatedMs: row.lastUpdatedMs,
    lastReportedMs: row.lastReportedMs,
    observedAtMs: row.observedAtMs,
  }));
}

export interface CanonicalBatteryState {
  deviceId: string;
  registryId: string;
  entityId: string;
  state: string | null;
  lastUpdatedMs: number | null;
}

/**
 * The canonical battery entity of every live device, with its latest cached state. The worker
 * feeds these into the (domain-owned) condition engine through an injected callback.
 */
export function readCanonicalBatteryStates(tx: Db): CanonicalBatteryState[] {
  return tx
    .select({
      deviceId: haDevice.deviceId,
      registryId: haEntity.registryId,
      entityId: haEntity.entityId,
      state: haEntityState.state,
      lastUpdatedMs: haEntityState.lastUpdatedMs,
    })
    .from(haDevice)
    .innerJoin(haEntity, eq(haEntity.registryId, haDevice.canonicalBatteryEntityId))
    .leftJoin(haEntityState, and(eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId)))
    .where(
      and(
        isNotNull(haDevice.canonicalBatteryEntityId),
        isNull(haDevice.removedAtMs),
        isNull(haEntity.removedAtMs),
      ),
    )
    .all();
}

/** Delete cached rows for entities no longer interesting. Housekeeping after a link is removed. */
export function pruneUninterestingStates(handle: DbHandle): number {
  return writeTx(handle.db, (tx) => {
    const wanted = interestingEntityIds(tx);
    const existing = tx.select({ entityId: haEntityState.entityId }).from(haEntityState).all();
    const stale = existing.map((row) => row.entityId).filter((id) => !wanted.has(id));
    if (stale.length === 0) return 0;
    const result = tx.delete(haEntityState).where(inArray(haEntityState.entityId, stale)).run();
    return Number(result.changes ?? 0);
  });
}

/** How many rows the cache holds. Used by `integration_status.entity_count`. */
export function countCachedStates(tx: Db): number {
  const row = tx.select({ n: sql<number>`count(*)` }).from(haEntityState).get();
  return row?.n ?? 0;
}

function parseAttributes(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
