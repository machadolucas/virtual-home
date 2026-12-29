/**
 * The wire between `HaSocket` (transport, no database) and `src/server/ha/*` (database, no HA
 * protocol). Everything stateful and awkward about the HA integration meets here:
 *
 *   socket 'state'         -> integration_status (+ integration.status event)
 *   socket 'snapshot'      -> registry cache, state cache, battery signals, location suggestions
 *   socket 'registry'      -> a single re-listed registry
 *   socket 'state_changed' -> 250 ms coalescing buffer -> state cache -> ha.state outbox events
 *   new equipment links    -> one batched state read for missing observations
 *   every hour             -> full re-list, as a safety net for a missed signal
 *
 * The low-battery engine receives readings through the injected `onBatterySignal` callback. The
 * two configured ventilation sensors also get focused reads to refresh HA report timestamps.
 *
 * The 250 ms buffer is stage 1 of the two-stage coalescing in
 * `docs/design-notes/auth-security-operations.md` §7.3, and it is the important stage: HA sends
 * every state change on the instance (~3300 entities), and without it the outbox would grow at
 * HA's event rate instead of at the household's.
 */
import { and, inArray, isNull } from "drizzle-orm";
import { writeTx, type DbHandle } from "@/db/client";
import { VENTILATION_FANS, VENTILATION_POLL_MS } from "@/domain/ventilationFeedback";
import { EVENT_TOPICS, publish, type OutboxItem } from "@/server/events/outbox";
import {
  applyRegistryList,
  applyRegistryLists,
  applySnapshot,
  suggestLocationMappings,
} from "@/server/ha/registryCache";
import {
  applyStatesTx,
  applyStateChangedTx,
  interestingEntityIdsForStates,
  readCanonicalBatteryStates,
  readSnapshot,
  type HaStateRecord,
} from "@/server/ha/stateCache";
import { writeIntegrationStatus } from "@/server/ha/status";
import { readVentilationFeedback, ventilationEntities } from "@/server/ha/ventilationFeedback";
import { log } from "@/server/log";
import { haEntity, type IntegrationState } from "@/db/schema/ha";
import type {
  HaRegistryRefresh,
  HaSnapshot,
  HaSocket,
  HaStatus,
} from "@/worker/ha/socket";
import type { HaState, HaStateChangedData } from "@/worker/ha/protocol";
import { watchLinkedReadings } from "./linkedReadings";

/** The slice of the timer API the bridge uses. `ManualClock` in tests satisfies it as-is. */
export interface HaBridgeClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type BatterySignalHandler = (
  entityRegistryId: string,
  rawState: string,
  lastUpdatedMs: number,
  observedTimestampOnly?: boolean,
) => void;

export interface HaBridgeOptions {
  handle: DbHandle;
  socket: HaSocket;
  clock?: HaBridgeClock;
  /**
   * Called for every reading of a device's canonical battery entity (on snapshot and on change).
   * Injected so the bridge does not depend on `src/domain`.
   */
  onBatterySignal?: BatterySignalHandler;
  /** Stage-1 coalescing window. Default 250 ms. */
  coalesceMs?: number;
  /** Full re-list safety net. Default 1 h. `0` disables it. */
  relistIntervalMs?: number;
  /** Check for newly active equipment links. Default 2 s. `0` disables it. */
  linkedReadingsIntervalMs?: number;
  /** Redacted out of `integration_status.last_error`. */
  token?: string | null;
  /** Worker-only HTTP read of a bound sensor. No reading is reported for a failed request. */
  fetchVentilationState?: (entityId: string) => Promise<HaState | null>;
}

export interface HaBridge {
  /** Detach every listener and cancel every timer. Idempotent. */
  stop(): void;
  /** Flush the coalescing buffer now. Exposed for tests and for a clean shutdown. */
  flush(): void;
  /** Whether HA has confirmed the owner of this address since its last registry change. */
  isEntityIdentityCurrent(entityId: string): boolean;
  /** Rows currently waiting in the coalescing buffer. */
  readonly pending: number;
}

const DEFAULT_COALESCE_MS = 250;
const DEFAULT_RELIST_MS = 3_600_000;

const realClock: HaBridgeClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const handle = globalThis.setTimeout(callback, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

/**
 * `HaSocket` has a `backoff` state that `integration_status` does not: from the household's point
 * of view "waiting to retry" and "not connected" are the same sentence.
 */
function toIntegrationState(state: HaStatus["state"]): IntegrationState {
  return state === "backoff" ? "disconnected" : state;
}

function stateItem(record: HaStateRecord, atMs: number): OutboxItem {
  return {
    topic: EVENT_TOPICS.haState,
    entityKey: record.entityId,
    // Exactly the shape `src/house/store/haSse.ts` parses.
    payload: {
      state: record.state,
      attributes: record.attributes,
      lastUpdated: record.lastUpdatedMs,
      lastReported: record.lastReportedMs,
      observedAt: record.observedAtMs,
      registryId: record.registryId,
    },
    atMs,
  };
}

function removedStateItem(entityId: string, registryId: string | null | undefined, at: number): OutboxItem {
  return {
    topic: EVENT_TOPICS.haState,
    entityKey: entityId,
    payload: { state: "unavailable", removed: true, registryId, lastUpdated: at, observedAt: at },
    atMs: at,
  };
}

export function startHaBridge(options: HaBridgeOptions): HaBridge {
  const { handle, socket } = options;
  const clock = options.clock ?? realClock;
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  const relistIntervalMs = options.relistIntervalMs ?? DEFAULT_RELIST_MS;
  const onBatterySignal = options.onBatterySignal;
  const token = options.token ?? null;

  /** Stage-1 buffer: last write wins per entity. A dimmer sweep collapses to one row. */
  const buffer = new Map<string, HaStateChangedData>();
  const invalidEntityIds = new Set<string>();
  let registryEpoch = 0;
  let socketEpoch = 0;
  let pendingRecovery: Set<string> | null = null;
  const linkedReadings = watchLinkedReadings({
    handle, socket, clock, stateItem, intervalMs: options.linkedReadingsIntervalMs ?? 2_000,
    blocked: address => invalidEntityIds.has(address) || buffer.has(address) || !!pendingRecovery?.has(address),
  });
  /** At most the two configured fan reads are in flight. */
  const fanReads = new Set<{ entityId: string; invalidated: boolean }>();
  let flushTimer: unknown = null;
  let relistTimer: unknown = null;
  let ventilationTimer: unknown = null;
  let stopped = false;
  /** Reconnects since start: every re-entry into `connecting` after the first. */
  let reconnectCount = 0;
  let sawConnecting = false;

  /* -------------------------------------------------------------- batteries */

  /** entity_id -> registry_id for the canonical battery entities. */
  function canonicalBatteryIndex(): Map<string, string> {
    const rows = readCanonicalBatteryStates(handle.db);
    return new Map(rows.map((row) => [row.entityId, row.registryId]));
  }

  function emitBatterySignals(records: readonly HaStateRecord[]): void {
    if (!onBatterySignal || records.length === 0) return;
    const canonical = canonicalBatteryIndex();
    for (const record of records) {
      const registryId = canonical.get(record.entityId);
      if (!registryId) continue;
      onBatterySignal(registryId, record.state, record.lastUpdatedMs, record.observedTimestampOnly);
    }
  }

  /* ------------------------------------------------------------------ flush */

  function flush(): void {
    if (flushTimer !== null) {
      clock.clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (buffer.size === 0) return;
    const events = [...buffer.values()];
    buffer.clear();
    const at = clock.now();

    let written: HaStateRecord[];
    try {
      written = writeTx(handle.db, (tx) => {
        // Resolve the live set once per flush, including sensors whose type exists only in state.
        const wanted = interestingEntityIdsForStates(
          tx,
          events.flatMap((event) => event.new_state ? [event.new_state] : []),
        );
        const records: HaStateRecord[] = [];
        const items: OutboxItem[] = [];
        for (const event of events) {
          const outcome = applyStateChangedTx(tx, event, at, wanted);
          if (outcome.record) {
            records.push(outcome.record);
            items.push(stateItem(outcome.record, at));
          } else if (outcome.removed) {
            items.push(removedStateItem(outcome.entityId, outcome.removedRegistryId, at));
          }
        }
        if (items.length) publish(tx, items);
        return records;
      });
    } catch (err) {
      log.error({ err, events: events.length }, "ha bridge: state flush failed");
      return;
    }

    emitBatterySignals(written);
  }

  function scheduleFlush(): void {
    if (stopped || flushTimer !== null) return;
    flushTimer = clock.setTimeout(() => {
      flushTimer = null;
      flush();
    }, coalesceMs);
  }

  /* --------------------------------------------------------------- handlers */

  const onState = (status: HaStatus): void => {
    if (status.state !== "subscribed") {
      socketEpoch += 1;
      linkedReadings.reset();
    }
    if (status.state === "connecting") {
      buffer.clear();
      if (sawConnecting) reconnectCount += 1;
      sawConnecting = true;
    }
    try {
      writeIntegrationStatus(
        handle,
        {
          state: toIntegrationState(status.state),
          haVersion: status.haVersion ?? undefined,
          lastError: status.error ?? null,
          lastOkAtMs: status.state === "subscribed" ? status.at : undefined,
          reconnectCount,
          heartbeatAtMs: status.at,
          atMs: status.at,
        },
        token,
      );
    } catch (err) {
      log.error({ err, state: status.state }, "ha bridge: status write failed");
    }
  };

  const onSnapshot = (snapshot: HaSnapshot): void => {
    linkedReadings.reset();
    const at = snapshot.at;
    try {
      // Registry first: the state cache's "is this interesting" question needs the links and the
      // canonical battery pointers to already be right.
      const sync = applySnapshot(handle, snapshot, at);

      const { written, startLinkChecks } = writeTx(handle.db, (tx) => {
        const records = applyStatesTx(tx, snapshot.states, at, { onlyInteresting: true });
        if (records.length > 0) {
          publish(
            tx,
            records.map((record) => stateItem(record, at)),
          );
        }
        // Establish the link baseline in the same transaction as the connect snapshot.
        return { written: records, startLinkChecks: linkedReadings.snapshot(tx) };
      });

      startLinkChecks?.();
      invalidEntityIds.clear();
      pendingRecovery = null;
      emitBatterySignals(written);
      suggestLocationMappings(handle, at);

      writeIntegrationStatus(
        handle,
        {
          state: "subscribed",
          haVersion: snapshot.haVersion ?? undefined,
          lastOkAtMs: at,
          heartbeatAtMs: at,
          entityCount: snapshot.entities.length,
          lastError: null,
          reconnectCount,
          atMs: at,
        },
        token,
      );

      log.info(
        {
          entities: sync.entitiesSeen,
          devices: sync.devicesSeen,
          renames: sync.renamesDetected,
          removals: sync.removalsDetected,
          statesCached: written.length,
          skipped: snapshot.skipped,
        },
        "ha snapshot applied",
      );
    } catch (err) {
      log.error({ err }, "ha bridge: snapshot apply failed");
    }
  };

  const onRegistryUpdated = ({ registry, entityIds }: { registry: HaRegistryRefresh["registry"]; entityIds?: readonly string[] }): void => {
    linkedReadings.registry(registry, false);
    if (registry === "entity" || registry === "device") registryEpoch += 1;
    if (!entityIds?.length) return;
    for (const entityId of entityIds) {
      invalidEntityIds.add(entityId);
      pendingRecovery?.delete(entityId);
      buffer.delete(entityId);
      for (const read of fanReads) {
        if (read.entityId === entityId) read.invalidated = true;
      }
    }
  };

  function readInvalidBeforeSync(): HaStateRecord[] {
    return invalidEntityIds.size ? readSnapshot(handle.db, invalidEntityIds) : [];
  }

  /** Withdraw old ownership before resuming the live stream, even if the new owner is unlinked. */
  function withdrawReusedReadings(previous: readonly HaStateRecord[]): void {
    if (!invalidEntityIds.size) return;
    const ids = [...invalidEntityIds];
    const at = clock.now();
    writeTx(handle.db, (tx) => {
      const bindings = tx.select({ entityId: haEntity.entityId, registryId: haEntity.registryId })
        .from(haEntity).where(and(inArray(haEntity.entityId, ids), isNull(haEntity.removedAtMs))).all();
      const confirmed = new Map(bindings.map(({ entityId, registryId }) => [entityId, registryId]));
      const previousOwners = previous.flatMap(({ registryId }) => registryId === null ? [] : [registryId]);
      const surviving = new Set(previousOwners.length ? tx.select({ registryId: haEntity.registryId }).from(haEntity)
        .where(and(inArray(haEntity.registryId, previousOwners), isNull(haEntity.removedAtMs))).all()
        .map(({ registryId }) => registryId) : []);
      // The registry transaction may already have moved or deleted a reading. Its old ownership
      // still needs to be withdrawn from clients before a fresh snapshot is sent.
      const withdrawn = new Map<string, string | null>();
      for (const { entityId, registryId } of previous) {
        const owner = confirmed.get(entityId);
        if (registryId === (owner ?? null)) continue;
        // A simple rename still follows its stable identity. Withdraw when the address was
        // reassigned or the former owner was removed.
        if (owner === undefined && registryId !== null && surviving.has(registryId)) continue;
        withdrawn.set(entityId, registryId);
      }
      for (const cached of readSnapshot(tx, ids)) {
        if (cached.registryId === (confirmed.get(cached.entityId) ?? null)) continue;
        const removed = applyStateChangedTx(tx, { entity_id: cached.entityId, new_state: null }, at);
        if (removed.removed) withdrawn.set(cached.entityId, removed.removedRegistryId ?? null);
      }
      const items = [...withdrawn].map(([entityId, registryId]) => removedStateItem(entityId, registryId, at));
      if (items.length) publish(tx, items);
    });
  }

  /** A reading observed before the new owner was confirmed cannot be replayed. */
  async function restoreEntityReadings(): Promise<void> {
    if (!invalidEntityIds.size) return;
    const affected = new Set([...(pendingRecovery ?? []), ...invalidEntityIds]);
    invalidEntityIds.clear();
    pendingRecovery = affected;
    const session = socketEpoch;
    const current = () => !stopped && pendingRecovery === affected && session === socketEpoch;
    try {
      const states = await socket.getStates();
      if (!current() || !affected.size) return;
      const at = clock.now();
      const fresh = new Map(states.filter((state) => affected.has(state.entity_id)).map((state) => [state.entity_id, state]));
      const records = writeTx(handle.db, (tx) => {
        const written = applyStatesTx(tx, [...fresh.values()], at);
        const items = written.map((record) => stateItem(record, at));
        for (const entityId of affected) {
          if (fresh.has(entityId)) continue;
          const removed = applyStateChangedTx(tx, { entity_id: entityId, new_state: null }, at);
          if (removed.removed) items.push(removedStateItem(entityId, removed.removedRegistryId, at));
        }
        if (items.length) publish(tx, items);
        return written;
      });
      emitBatterySignals(records);
    } catch (err) {
      if (current()) log.warn({ err }, "ha bridge: refreshed entity state read failed");
    } finally {
      if (pendingRecovery === affected) pendingRecovery = null;
    }
  }

  const onRegistry = (refresh: HaRegistryRefresh): void => {
    try {
      const previous = refresh.registry === "entity" ? readInvalidBeforeSync() : [];
      applyRegistryList(handle, refresh.registry, refresh.records, refresh.at);
      linkedReadings.registry(refresh.registry, true);
      if (refresh.registry === "device") registryEpoch += 1;
      if (refresh.registry === "entity") {
        registryEpoch += 1;
        withdrawReusedReadings(previous);
        void restoreEntityReadings();
      }
      // A new or renamed area/floor may now match a location by name.
      if (refresh.registry === "area" || refresh.registry === "floor") {
        suggestLocationMappings(handle, refresh.at);
      }
    } catch (err) {
      log.error({ err, registry: refresh.registry }, "ha bridge: registry refresh failed");
    }
  };

  const onStateChanged = (data: HaStateChangedData): void => {
    if (stopped || invalidEntityIds.has(data.entity_id)) return;
    // The address is confirmed. This event (including a deletion) supersedes a pending snapshot.
    pendingRecovery?.delete(data.entity_id);
    linkedReadings.supersede(data.entity_id);
    buffer.set(data.entity_id, data);
    scheduleFlush();
  };

  socket.on("state", onState);
  socket.on("snapshot", onSnapshot);
  socket.on("registry", onRegistry);
  socket.on("registry_updated", onRegistryUpdated);
  socket.on("state_changed", onStateChanged);

  function scheduleVentilationPoll(): void {
    if (stopped || !options.fetchVentilationState) return;
    ventilationTimer = clock.setTimeout(() => {
      ventilationTimer = null;
      void refreshVentilation().finally(scheduleVentilationPoll);
    }, VENTILATION_POLL_MS);
  }

  async function refreshVentilation(): Promise<void> {
    const fetchState = options.fetchVentilationState;
    if (!fetchState || socket.state !== "subscribed") return;
    const session = socketEpoch;
    try {
      const config = readVentilationFeedback(handle.db);
      const ids = VENTILATION_FANS.map((fan) => config[fan]).filter((id) => id !== null);
      if (ids.length === 0) return;
      const entities = ventilationEntities(handle.db, config);
      const startedAt = clock.now();
      const results = await Promise.allSettled(ids.map(async (registryId) => {
        const entityId = entities.find((entity) => entity.registryId === registryId)?.entityId ?? null;
        if (!entityId) return { registryId, entityId, state: null };
        if (invalidEntityIds.has(entityId)) return null;
        const read = { entityId, invalidated: false };
        fanReads.add(read);
        const state = await fetchState(entityId);
        return { registryId, entityId, state, read };
      }));
      if (stopped || session !== socketEpoch || socket.state !== "subscribed") return;
      const at = clock.now();
      writeTx(handle.db, (tx) => {
        const currentConfig = readVentilationFeedback(tx);
        const currentBindings = ventilationEntities(tx, currentConfig);
        const items: OutboxItem[] = [];
        for (const result of results) {
          if (result.status !== "fulfilled" || !result.value) continue;
          const { registryId, entityId, state, read } = result.value;
          if (read?.invalidated || (entityId && invalidEntityIds.has(entityId))) continue;
          if (state && state.entity_id !== entityId) continue;
          if (!VENTILATION_FANS.some((fan) => currentConfig[fan] === registryId)) continue;
          const current = currentBindings.find((entity) => entity.registryId === registryId);
          if ((current?.entityId ?? null) !== entityId) continue;
          if (entityId && (readSnapshot(tx, [entityId])[0]?.observedAtMs ?? 0) > startedAt) continue;
          if (entityId) {
            pendingRecovery?.delete(entityId);
            linkedReadings.supersede(entityId);
          }
          if (state) {
            items.push(...applyStatesTx(tx, [state], at, { onlyInteresting: false })
              .map((record) => stateItem(record, at)));
          } else {
            if (entityId) applyStateChangedTx(tx, { entity_id: entityId, new_state: null }, at);
            // Publish a missing reading without inventing a measurement in the cache.
            items.push({
              topic: EVENT_TOPICS.haState,
              entityKey: entityId ?? registryId,
              atMs: at,
              payload: { state: "unavailable", registryId, observedAt: at },
            });
          }
        }
        publish(tx, items);
      });
    } catch (err) {
      log.warn({ err }, "ha bridge: configured ventilation feedback refresh failed");
    } finally {
      fanReads.clear();
    }
  }

  /* ------------------------------------------------------- re-list safety net */

  function scheduleRelist(): void {
    if (stopped || relistIntervalMs <= 0) return;
    relistTimer = clock.setTimeout(() => {
      relistTimer = null;
      void relistNow().finally(scheduleRelist);
    }, relistIntervalMs);
  }

  async function relistNow(): Promise<void> {
    if (stopped) return;
    const revision = registryEpoch;
    const session = socketEpoch;
    try {
      const lists = await socket.listRegistries();
      if (stopped || revision !== registryEpoch || session !== socketEpoch) return;
      const previous = readInvalidBeforeSync();
      applyRegistryLists(handle, lists, clock.now());
      linkedReadings.registry("entity", true);
      linkedReadings.registry("device", true);
      withdrawReusedReadings(previous);
      void restoreEntityReadings();
      suggestLocationMappings(handle, clock.now());
    } catch (err) {
      // A failed safety net is not an incident: the next signal or reconnect re-syncs anyway.
      log.warn({ err }, "ha bridge: hourly re-list failed");
    }
  }

  scheduleRelist();
  scheduleVentilationPoll();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      linkedReadings.reset();
      socket.off("state", onState);
      socket.off("snapshot", onSnapshot);
      socket.off("registry", onRegistry);
      socket.off("registry_updated", onRegistryUpdated);
      socket.off("state_changed", onStateChanged);
      if (flushTimer !== null) {
        clock.clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (relistTimer !== null) {
        clock.clearTimeout(relistTimer);
        relistTimer = null;
      }
      if (ventilationTimer !== null) {
        clock.clearTimeout(ventilationTimer);
        ventilationTimer = null;
      }
      buffer.clear();
    },
    flush,
    isEntityIdentityCurrent: (entityId) => !invalidEntityIds.has(entityId),
    get pending() {
      return buffer.size;
    },
  };
}
