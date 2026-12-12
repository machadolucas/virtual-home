import "server-only";
import fs from "node:fs";
import { type SQL, and, asc, countDistinct, desc, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import { loadEnv } from "@/env";
import {
  appAlert,
  asset,
  assetHaLink,
  backupRun,
  haEntity,
  haNotifyCommand,
  haSyncRun,
  location,
  processMetric,
  user,
  type AppAlertKind,
  type AppAlertSeverity,
  type NotifyCommandState,
} from "@/db/schema";
import { readIntegrationStatus, workerAlive, type IntegrationStatusRow } from "@/server/ha/status";
import type { MetricSample } from "@/features/settings/format";
import { SUPERSEDED_COMMAND } from "@/domain/notify/outbox";

/**
 * A size the filesystem either gave us, told us does not exist, or refused.
 *
 * The three are different sentences on screen. A `null` that means both "there is no WAL" and
 * "the stat failed" turns an unreadable file into a confident "None", which is the same class of
 * bug as rendering `unavailable` as a value.
 */
export type FileSize =
  | { kind: "bytes"; bytes: number }
  | { kind: "absent" }
  | { kind: "unreadable" };

export interface StorageFigures {
  dbBytes: FileSize;
  walBytes: FileSize;
  /** `null` when the attachments directory could not be read at all. */
  attachmentsBytes: number | null;
  dbPath: string;
}

/**
 * Database and attachment sizes straight off the filesystem.
 *
 * WAL size is separate from the database size because a large WAL is its own signal: it means
 * checkpoints are not keeping up, which SQLite will not tell you any other way.
 */
export function readStorage(): StorageFigures {
  const env = loadEnv();
  return {
    dbPath: env.dbPath,
    dbBytes: fileSize(env.dbPath),
    walBytes: fileSize(`${env.dbPath}-wal`),
    attachmentsBytes: dirSize(env.attachDir),
  };
}

/**
 * `ENOENT` is "there is no such file", which is a fact. Anything else is "we could not look",
 * which is not — and the two must not collapse into one `null`.
 */
function fileSize(filePath: string): FileSize {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? { kind: "bytes", bytes: stat.size } : { kind: "absent" };
  } catch (err) {
    return isNotFound(err) ? { kind: "absent" } : { kind: "unreadable" };
  }
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/** Byte count for the recursive walk, where "could not stat this one child" simply contributes 0. */
function statSize(filePath: string): number | null {
  const size = fileSize(filePath);
  return size.kind === "bytes" ? size.bytes : null;
}

/**
 * Recursive directory size. Bounded by the attachments tree, which is a few thousand files at
 * most; a household's photo library is not a data-warehouse scan.
 */
function dirSize(dir: string): number | null {
  let total = 0;
  let sawSomething = false;
  const walk = (current: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    sawSomething = true;
    for (const entry of entries) {
      const child = `${current}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(child, depth + 1);
      } else if (entry.isFile()) {
        const size = statSize(child);
        if (size !== null) total += size;
      }
    }
  };
  walk(dir, 0);
  return sawSomething ? total : null;
}

export interface AlertRow {
  id: string;
  kind: AppAlertKind;
  severity: AppAlertSeverity;
  title: string;
  body: string | null;
  entityTable: string | null;
  entityId: string | null;
  linkedAssetId: string | null;
  linkedAssetName: string | null;
  groupSize: number;
  /** Number of units in the bell's connection review. Zero outside the summary. */
  connectionUnits?: number;
  /** Cheap eligibility hint. Replacement discovery runs only on explicit review. */
  isPowerReading?: boolean;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
  seenCount: number;
  acknowledgedAtMs: number | null;
  acknowledgedByName: string | null;
}

export interface SystemHealth {
  integration: IntegrationStatusRow | null;
  workerAlive: boolean;
  heartbeatPeriodMs: number;
  storage: StorageFigures;
  /** The newest run, whatever its outcome. Never the newest *successful* one — see below. */
  lastBackup: typeof backupRun.$inferSelect | null;
  /** The newest run that succeeded, which may be much older than `lastBackup`, or absent. */
  lastSuccessfulBackup: typeof backupRun.$inferSelect | null;
  recentBackups: (typeof backupRun.$inferSelect)[];
  lastSyncRun: typeof haSyncRun.$inferSelect | null;
  webMetrics: MetricSample[];
  workerMetrics: MetricSample[];
  notifyStateCounts: Record<NotifyCommandState, number>;
  /** Notify commands that ended badly: `failed` *and* `abandoned`, matching the headline count. */
  notifyFailures: {
    id: string;
    notifyService: string;
    kind: string;
    state: NotifyCommandState;
    attemptCount: number;
    lastError: string | null;
    createdAtMs: number;
  }[];
  alerts: AlertRow[];
  nowMs: number;
}

const DAY_MS = 86_400_000;

/**
 * Everything `/settings/system` renders.
 *
 * Every figure here is either measured or absent. There is no "healthy" derived from the absence
 * of a problem: `workerAlive` is a heartbeat comparison, and a missing `backup_run` row renders as
 * "no backup recorded", which is the alert rather than a blank.
 */
export function readSystemHealth(tx: Db, nowMs = Date.now()): SystemHealth {
  const env = loadEnv();
  const integration = readIntegrationStatus(tx);
  const since = nowMs - DAY_MS;

  const metricsFor = (role: "web" | "worker"): MetricSample[] =>
    tx
      .select({ atMs: processMetric.atMs, rssBytes: processMetric.rssBytes })
      .from(processMetric)
      .where(and(eq(processMetric.role, role), gte(processMetric.atMs, since)))
      .orderBy(asc(processMetric.atMs))
      .all();

  const notifyStateCounts: Record<NotifyCommandState, number> = {
    queued: 0,
    claimed: 0,
    sent: 0,
    failed: 0,
    abandoned: 0,
  };
  const reportableNotifications = or(
    isNull(haNotifyCommand.lastError),
    ne(haNotifyCommand.lastError, SUPERSEDED_COMMAND),
  );
  for (const row of tx
    .select({ state: haNotifyCommand.state, n: sql<number>`count(*)` })
    .from(haNotifyCommand)
    .where(reportableNotifications)
    .groupBy(haNotifyCommand.state)
    .all()) {
    notifyStateCounts[row.state] = row.n;
  }

  const notifyFailures = tx
    .select({
      id: haNotifyCommand.id,
      notifyService: haNotifyCommand.notifyService,
      kind: haNotifyCommand.kind,
      state: haNotifyCommand.state,
      attemptCount: haNotifyCommand.attemptCount,
      lastError: haNotifyCommand.lastError,
      createdAtMs: haNotifyCommand.createdAtMs,
    })
    .from(haNotifyCommand)
    // Both terminal failure states, because the headline counts both. Querying only `failed` left
    // "Failed or given up: 1" sitting above an empty list — and nothing in the codebase ever
    // writes `failed` on this table, so the list was empty whatever the count said.
    .where(and(inArray(haNotifyCommand.state, ["failed", "abandoned"]), reportableNotifications))
    .orderBy(desc(haNotifyCommand.createdAtMs))
    .limit(10)
    .all();

  const recentBackups = tx
    .select()
    .from(backupRun)
    .orderBy(desc(backupRun.createdAtMs))
    .limit(5)
    .all();

  // The newest run, outcome included — not the newest run that happened to work. Showing the last
  // success under the heading "Last backup" let a green tick sit directly above three newer failed
  // rows, which is the one thing this page promises not to do. The last success is a real and
  // useful figure, so it is reported as itself, next to it.
  const lastBackup = recentBackups[0] ?? null;
  const lastSuccessfulBackup =
    tx
      .select()
      .from(backupRun)
      .where(eq(backupRun.ok, true))
      .orderBy(desc(backupRun.createdAtMs))
      .limit(1)
      .get() ?? null;

  return {
    integration,
    workerAlive: workerAlive(integration, nowMs, env.VH_WORKER_HEARTBEAT_MS),
    heartbeatPeriodMs: env.VH_WORKER_HEARTBEAT_MS,
    storage: readStorage(),
    lastBackup,
    lastSuccessfulBackup,
    recentBackups,
    lastSyncRun:
      tx.select().from(haSyncRun).orderBy(desc(haSyncRun.startedAtMs)).limit(1).get() ?? null,
    webMetrics: metricsFor("web"),
    workerMetrics: metricsFor("worker"),
    notifyStateCounts,
    notifyFailures,
    alerts: readAlerts(tx),
    nowMs,
  };
}

// Keep background battery telemetry available in System and All open alerts. Only suppress a
// known, unreferenced battery warning. Missing metadata and errors stay visible by default.
const unusedBattery = sql`CASE WHEN ${appAlert.kind} = 'stale_sensor' AND ${appAlert.severity} = 'warning'
  AND ${appAlert.entityTable} = 'ha_entity' AND ${appAlert.dedupeKey} = 'stale_sensor:entity:' || ${appAlert.entityId}
  THEN EXISTS (
    SELECT 1 FROM ha_entity e JOIN ha_device d ON d.device_id=e.device_id
    WHERE e.registry_id=${appAlert.entityId} AND d.canonical_battery_entity_id=e.registry_id
      AND NOT EXISTS (SELECT 1 FROM asset_ha_link l LEFT JOIN ha_entity linked ON linked.registry_id=l.ha_entity_registry_id
        WHERE l.link_state IN ('active','renamed','missing') AND (l.ha_device_id=d.device_id OR linked.device_id=d.device_id))
      AND NOT EXISTS (SELECT 1 FROM condition_rule r WHERE r.enabled=1 AND r.kind='low_battery'
        AND (r.scope='all_batteries' OR r.ha_entity_registry_id=e.registry_id))
      AND NOT EXISTS (SELECT 1 FROM condition_episode ep WHERE ep.ha_entity_registry_id=e.registry_id AND ep.closed_at_ms IS NULL)
  ) ELSE 0 END`;

export function openAlertFilter(unseenOnly = false) {
  return and(isNull(appAlert.resolvedAtMs),
    or(ne(appAlert.kind, "ha_entity_renamed"), ne(appAlert.severity, "info")),
    unseenOnly ? and(isNull(appAlert.acknowledgedAtMs), sql`NOT (${unusedBattery})`) : undefined);
}

const linkJoin = and(eq(appAlert.entityTable, "asset_ha_link"), eq(assetHaLink.id, appAlert.entityId));
const severityRank = sql`CASE ${appAlert.severity} WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END`;
// Only the bell combines missing connections. Each alert retains its own review, link and seen state.
const bellKey = sql<string>`CASE WHEN ${appAlert.kind}='ha_link_missing' AND ${appAlert.severity}='warning'
  AND ${assetHaLink.assetId} IS NOT NULL THEN 'equipment:' || ${assetHaLink.assetId} ELSE 'alert:' || ${appAlert.id} END`;

// A single review for disconnected equipment. Keep the whole device separate if any
// of its warnings affects a control, battery, active rule or open condition episode.
// Unknown or manually raised warnings keep their normal place in the bell.
function bellGroups(tx: Db, unseenOnly: boolean) {
  const ordinary = sql`CASE WHEN ${appAlert.kind}='ha_link_missing' AND ${appAlert.severity}='warning'
    AND ${appAlert.dedupeKey}='ha_link_missing:' || ${assetHaLink.id}
    AND ${assetHaLink.linkState}='missing' AND ${assetHaLink.role} IN ('status','primary','power','diagnostic')
    AND NOT EXISTS (SELECT 1 FROM condition_rule r WHERE r.enabled=1 AND
      (r.asset_id=${assetHaLink.assetId} OR r.ha_entity_registry_id=${assetHaLink.haEntityRegistryId}
        OR (r.scope='all_batteries' AND EXISTS (SELECT 1 FROM ha_device d
          WHERE d.canonical_battery_entity_id IS NOT NULL AND
          (d.device_id=${assetHaLink.haDeviceId} OR d.canonical_battery_entity_id=${assetHaLink.haEntityRegistryId})))))
    AND NOT EXISTS (SELECT 1 FROM condition_episode ep WHERE ep.closed_at_ms IS NULL AND
      (ep.asset_id=${assetHaLink.assetId} OR ep.ha_entity_registry_id=${assetHaLink.haEntityRegistryId}))
    THEN 1 ELSE 0 END`;
  return tx.select({
    key: bellKey.as("group_key"),
    bucket: sql<string>`CASE WHEN min(${ordinary})=1 THEN 'connections' ELSE ${bellKey} END`.as("bucket"),
    latest: sql<number>`max(${appAlert.lastSeenAtMs})`.as("latest"),
    priority: sql<number>`min(${severityRank})`.as("priority"),
  }).from(appAlert).leftJoin(assetHaLink, linkJoin).where(openAlertFilter(unseenOnly))
    .groupBy(bellKey).as("bell_groups");
}

export function countBellGroups(tx: Db, unseenOnly: boolean) {
  const groups = bellGroups(tx, unseenOnly);
  return tx.select({ n: countDistinct(groups.bucket) }).from(groups).get()?.n ?? 0;
}

const missingPowerReading = and(eq(appAlert.kind, "ha_link_missing"), eq(assetHaLink.linkState, "missing"),
  eq(assetHaLink.linkKind, "entity"), eq(assetHaLink.role, "power"))!;

/** Recheck the whole unit, including its already-seen warnings. A battery, control,
 * enabled rule or open episode keeps that unit in the detailed review flow. */
export function routinePowerSources(tx: Db, ids: string[]) {
  const groups = bellGroups(tx, false);
  return tx.select({
    alertId: appAlert.id, assetId: asset.id, linkId: assetHaLink.id, room: location.name,
    since: appAlert.firstSeenAtMs, seen: appAlert.acknowledgedAtMs,
  }).from(appAlert)
    .innerJoin(assetHaLink, linkJoin)
    .innerJoin(groups, and(eq(groups.key, bellKey), eq(groups.bucket, "connections")))
    .innerJoin(asset, eq(asset.id, assetHaLink.assetId))
    .leftJoin(location, eq(location.id, asset.locationId))
    .innerJoin(haEntity, eq(haEntity.registryId, assetHaLink.haEntityRegistryId))
    .where(and(openAlertFilter(), inArray(appAlert.id, ids), missingPowerReading,
      eq(asset.isVirtual, false), isNull(asset.replacedByAssetId), eq(haEntity.domain, "sensor"),
      sql`${haEntity.removedAtMs} IS NOT NULL AND ${haEntity.registryId} <> ${haEntity.entityId}
        AND NOT EXISTS (SELECT 1 FROM ha_entity reused WHERE reused.removed_at_ms IS NULL
          AND reused.entity_id=${assetHaLink.entityIdSnapshot})
        AND EXISTS (SELECT 1 FROM ha_device d WHERE d.device_id=${haEntity.deviceId}
          AND d.disabled_by IS NULL AND d.removed_at_ms IS NULL AND d.entry_type IS NULL)
        AND NOT EXISTS (SELECT 1 FROM asset_ha_link other
          LEFT JOIN ha_entity peer ON peer.registry_id=other.ha_entity_registry_id
          WHERE other.id<>${assetHaLink.id} AND other.link_state IN ('active','renamed','missing')
            AND coalesce(other.ha_device_id,peer.device_id)=${haEntity.deviceId}
            AND (other.asset_id<>${asset.id} OR (other.role='power' AND other.link_state='missing')))`))
    .orderBy(asc(asset.name), asc(appAlert.id)).limit(9).all();
}

export function readAlerts(tx: Db, limit = 25, options: { offset?: number; unseenOnly?: boolean; bell?: boolean } = {}): AlertRow[] {
  const filter = openAlertFilter(options.unseenOnly);
  const fields = {
    id: appAlert.id,
    kind: appAlert.kind,
    severity: appAlert.severity,
    // Keep the original incident in history. Read its current equipment name
    // through the stable link, even when the name changed while it was open.
    title: sql<string>`CASE WHEN ${appAlert.kind}='ha_link_missing' AND ${appAlert.severity}='warning'
      AND ${appAlert.dedupeKey}='ha_link_missing:' || ${assetHaLink.id}
      AND ${appAlert.title} GLOB 'Home Assistant link missing for *' AND ${asset.name} IS NOT NULL
      THEN ${asset.name} || ' · ' || CASE
        WHEN ${assetHaLink.linkKind}='device' THEN 'Home Assistant device missing'
        WHEN ${assetHaLink.role}='power' THEN 'Power connection missing'
        WHEN ${assetHaLink.role}='battery_level' THEN 'Battery reading missing'
        WHEN ${assetHaLink.role}='control' THEN 'Control missing'
        ELSE 'Home Assistant connection missing' END
      ELSE ${appAlert.title} END`,
    body: appAlert.body,
    entityTable: appAlert.entityTable,
    entityId: appAlert.entityId,
    linkedAssetId: assetHaLink.assetId,
    linkedAssetName: asset.name,
    isPowerReading: sql<boolean>`CASE WHEN ${missingPowerReading} THEN 1 ELSE 0 END`.mapWith(Boolean),
    firstSeenAtMs: appAlert.firstSeenAtMs,
    lastSeenAtMs: appAlert.lastSeenAtMs,
    seenCount: appAlert.seenCount,
    acknowledgedAtMs: appAlert.acknowledgedAtMs,
    acknowledgedByName: user.name,
  };
  const rows = (groupSize: SQL<number>, connectionUnits = sql<number>`0`) => tx.select({ ...fields, groupSize, connectionUnits })
    .from(appAlert)
    .leftJoin(user, eq(user.id, appAlert.acknowledgedBy))
    .leftJoin(assetHaLink, linkJoin)
    .leftJoin(asset, eq(asset.id, assetHaLink.assetId));
  if (!options.bell) return rows(sql<number>`1`).where(filter)
    .orderBy(severityRank, desc(appAlert.lastSeenAtMs), asc(appAlert.id))
    .limit(limit).offset(options.offset ?? 0).all();

  // Page whole cards. Within the connection summary show up to eight units,
  // then up to eight individual warnings per unit, preserving exact repair links.
  const groups = bellGroups(tx, !!options.unseenOnly);
  const review = sql`${groups.bucket}='connections'`;
  const cards = tx.select({
    key: groups.key,
    units: sql<number>`CASE WHEN ${review} THEN count(*) over (partition by ${groups.bucket}) ELSE 0 END`.as("units"),
    member: sql<number>`row_number() over (partition by ${groups.bucket} order by ${groups.latest} desc, ${groups.key})`.as("member"),
    card: sql<number>`dense_rank() over (order by ${groups.priority}, ${review},
      CASE WHEN ${review} THEN 0 ELSE ${groups.latest} END desc, ${groups.bucket})`.as("card"),
  }).from(groups).as("cards");
  const offset = options.offset ?? 0;
  const ranked = tx.select({
    alertId: appAlert.id,
    position: sql<number>`row_number() over (partition by ${bellKey} order by ${appAlert.lastSeenAtMs} desc, ${appAlert.id})`.as("position"),
    size: sql<number>`count(*) over (partition by ${bellKey})`.as("size"),
    units: cards.units, card: cards.card, member: cards.member,
  }).from(appAlert).leftJoin(assetHaLink, linkJoin).innerJoin(cards, eq(bellKey, cards.key))
    .where(and(filter, sql`${cards.member} <= 8 AND ${cards.card} > ${offset} AND ${cards.card} <= ${offset + limit}`)).as("ranked");
  return rows(sql<number>`${ranked.size}`,sql<number>`${ranked.units}`).innerJoin(ranked, eq(ranked.alertId, appAlert.id))
    .where(sql`${ranked.position} <= 8`).orderBy(asc(ranked.card), asc(ranked.member), asc(ranked.position)).all();
}

/** Convenience for pages that only need the health block. */
export function systemHealth(): SystemHealth {
  return readSystemHealth(getDb().db);
}
