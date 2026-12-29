import { and, eq, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { writeTx, type Db, type DbHandle } from "@/db/client";
import { asset, assetHaLink, haDevice, haEntity, haEntityState, haReview } from "@/db/schema";
import { publish, type OutboxItem } from "@/server/events/outbox";
import { applyStatesTx, type HaStateRecord } from "@/server/ha/stateCache";
import { log } from "@/server/log";
import type { HaRegistryName, HaState } from "./ha/protocol";
import type { HaSocket } from "./ha/socket";
import type { HaBridgeClock } from "./haBridge";

type Links = string;
type Batch = { links: Links; ids: string[]; targets: Map<string, string>; attempts: number };

const active = and(
  inArray(assetHaLink.linkState, ["active", "renamed"]), notInArray(assetHaLink.role, ["battery_level", "diagnostic"]),
);

/** The only idle query. Compare exact revisions, including in-place repairs and same-ms
 * delete/insert pairs. Label or note edits do not constitute a new connection.
 * One scalar crosses the SQLite boundary. Decode individual rows only on change. */
function revisions(tx: Db): Links {
  return tx.select({
    links: sql<string>`json_group_array(json_array(${assetHaLink.id}, ${assetHaLink.assetId},
      ${assetHaLink.haEntityRegistryId}, ${assetHaLink.haDeviceId}, ${assetHaLink.createdAtMs},
      ${assetHaLink.linkStateChangedAtMs}))`,
  }).from(assetHaLink).where(active).get()!.links;
}

function byId(links: Links) {
  const rows = JSON.parse(links) as [string, ...unknown[]][];
  return new Map(rows.map(([id, ...stamp]) => [id, JSON.stringify(stamp)]));
}

/** Expand only the changed links. Both direct and whole-device links require a current
 * address and an identity stronger than the address itself. */
function targets(tx: Db, ids: string[]): Map<string, string> {
  const deviceReview = alias(haReview, "device_review");
  const rows = tx.select({ address: haEntity.entityId, registryId: haEntity.registryId })
    .from(assetHaLink)
    .innerJoin(asset, eq(asset.id, assetHaLink.assetId))
    .innerJoin(haEntity, or(
      and(eq(assetHaLink.linkKind, "entity"), eq(haEntity.registryId, assetHaLink.haEntityRegistryId)),
      and(eq(assetHaLink.linkKind, "device"), eq(haEntity.deviceId, assetHaLink.haDeviceId)),
    ))
    .leftJoin(haDevice, eq(haDevice.deviceId, haEntity.deviceId))
    .leftJoin(haEntityState, and(
      eq(haEntityState.entityId, haEntity.entityId), eq(haEntityState.registryId, haEntity.registryId),
    ))
    .leftJoin(haReview, and(eq(haReview.kind, "entity"), eq(haReview.registryId, haEntity.registryId), eq(haReview.ignored, true)))
    .leftJoin(deviceReview, and(eq(deviceReview.kind, "device"), eq(deviceReview.registryId, haDevice.deviceId), eq(deviceReview.ignored, true)))
    .where(and(
      active, inArray(assetHaLink.id, ids),
      isNull(asset.replacedByAssetId), isNull(asset.removedOn), inArray(asset.status, ["installed", "planned"]),
      eq(asset.isVirtual, false), ne(asset.category, "software"),
      inArray(haEntity.domain, ["light", "switch", "sensor", "binary_sensor"]), ne(haEntity.registryId, haEntity.entityId),
      or(isNull(haEntity.stateClass), eq(haEntity.stateClass, "measurement")),
      isNull(haReview.registryId), isNull(deviceReview.registryId), isNull(haEntity.entityCategory),
      isNull(haEntity.removedAtMs), isNull(haEntity.disabledBy), isNull(haEntity.hiddenBy),
      isNull(haDevice.removedAtMs), isNull(haDevice.disabledBy),
      or(isNull(haDevice.canonicalBatteryEntityId), ne(haDevice.canonicalBatteryEntityId, haEntity.registryId)),
      sql`coalesce(${haEntity.deviceClass}, ${haEntity.originalDeviceClass}, '') <> 'battery'`,
      or(isNull(haEntityState.observedAtMs), lt(haEntityState.observedAtMs, assetHaLink.createdAtMs),
        lt(haEntityState.observedAtMs, assetHaLink.linkStateChangedAtMs)),
    )).all();
  return new Map(rows.map(({ address, registryId }) => [address, registryId]));
}

interface Options {
  handle: DbHandle;
  socket: HaSocket;
  clock: HaBridgeClock;
  intervalMs: number;
  blocked(address: string): boolean;
  stateItem(record: HaStateRecord, at: number): OutboxItem;
}

/** Only the worker fetches states. A quiet tick coalesces consecutive saves. Keep a single
 * request in flight, with one retry for errors and no repeating reads for absent states. */
export function watchLinkedReadings({ handle, socket, clock, intervalMs, blocked, stateItem }: Options) {
  let known: Links | null = null;
  let settling: Links | null = null;
  let deferrals = 0;
  let batch: Batch | null = null;
  let reading = false;
  let timer: unknown = null;
  const waiting = new Set<HaRegistryName>();

  function reset() {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    known = null;
    settling = null;
    batch = null;
    deferrals = 0;
    waiting.clear();
  }

  function schedule() {
    timer = clock.setTimeout(() => {
      timer = null;
      try {
        poll();
      } catch {
        log.warn({}, "ha bridge: could not check for new equipment links");
      }
      if (known) schedule();
    }, intervalMs);
  }

  function poll() {
    if (!known || reading || waiting.size || socket.state !== "subscribed") return;
    const links = revisions(handle.db);
    if (batch && batch.links !== links) batch = null;
    if (known === links) {
      settling = null;
      deferrals = 0;
      return;
    }
    const previous = byId(known);
    const ids = [...byId(links)].flatMap(([id, stamp]) => previous.get(id) === stamp ? [] : [id]);
    // Give a multi-save import one quiet tick, without waiting forever for a busy editor.
    if (ids.length && !batch && links !== settling && deferrals < 2) {
      settling = links;
      deferrals++;
      return;
    }
    settling = null;
    deferrals = 0;
    const wanted = ids.length ? targets(handle.db, ids) : new Map<string, string>();
    for (const [address, registryId] of wanted) {
      if (blocked(address) || (batch && batch.targets.get(address) !== registryId)) wanted.delete(address);
    }
    if (!wanted.size) {
      known = links;
      batch = null;
      return;
    }
    batch = { links, ids, targets: wanted, attempts: (batch?.attempts ?? 0) + 1 };
    void refresh(batch);
  }

  async function refresh(request: Batch) {
    reading = true;
    try {
      const states = await socket.getStates();
      if (request !== batch || socket.state !== "subscribed") return;
      const at = clock.now();
      // No synthetic removals. Only actual HA observations for this batch can be written.
      const fresh = new Map<string, HaState>();
      for (const state of states) {
        if (request.targets.has(state.entity_id) && !state.attributes.restored && state.attributes.device_class !== "battery") {
          fresh.set(state.entity_id, state);
        }
      }
      const selected = [...fresh.values()];
      for (let start = 0; start < selected.length; start += 500) {
        const current = writeTx(handle.db, tx => {
          // A new owner of the same address must not inherit a reply to the old selection.
          if (request.links !== revisions(tx)) return false;
          const missing = targets(tx, request.ids);
          const confirmed = selected.slice(start, start + 500).filter(({ entity_id: address }) =>
            !blocked(address) && missing.get(address) === request.targets.get(address));
          if (confirmed.length) {
            const written = applyStatesTx(tx, confirmed, at, { onlyInteresting: false });
            if (written.length) publish(tx, written.map(record => stateItem(record, at)));
          }
          return true;
        });
        if (!current) {
          batch = null;
          return;
        }
      }
      known = request.links;
      batch = null;
    } catch {
      if (request !== batch) return;
      if (request.attempts >= 2) {
        known = request.links;
        batch = null;
        log.warn({}, "ha bridge: equipment readings will wait for the next event or reconnect");
      }
    } finally {
      reading = false;
    }
  }

  return {
    reset,
    snapshot(tx: Db) {
      if (intervalMs <= 0) return;
      try {
        const baseline = revisions(tx);
        return () => {
          known = baseline;
          schedule();
        };
      } catch {
        // A failed optional check must not roll back the normal reconnect snapshot.
        log.warn({}, "ha bridge: equipment link checks deferred until reconnect");
      }
    },
    registry(registry: HaRegistryName, confirmed: boolean) {
      if (registry !== "device" && registry !== "entity") return;
      batch = null;
      if (confirmed) waiting.delete(registry);
      else waiting.add(registry);
    },
    supersede(address: string) {
      batch?.targets.delete(address);
    },
  };
}
