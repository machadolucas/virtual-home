import "server-only";
import { and, asc, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { Db } from "@/db/client";
import {
  asset,
  assetHaLink,
  conditionSignal,
  haEntity,
  haEntityState,
  location,
  maintenanceOccurrence,
  type AssetCategory,
  type AssetStatus,
  type HaLinkState,
} from "@/db/schema";
import { batteryDisplay, type BatteryDisplay } from "@/features/assets/battery";
import { isBatteryPercentage } from "@/features/assets/equipmentEntityRole";
import { batteryReadingMetadata } from "../ha/registry";
import type { LocalDate } from "@/domain/time";
import { sectionFor } from "@/features/maintenance/grouping";
import { householdToday } from "../settings/household";
import { reportedProducts } from "./haProduct";
import { equipmentSearchNames } from "./searchNames";
import type { EquipmentSearchNames } from "@/features/assets/searchNames";
import type { PlacementSymbol } from "@/house/model/placementSymbols";
import { equipmentDirectoryLocationId, equipmentHouseData } from "../equipmentHouse";
import { mappedHouseLocations } from "../houseLocations";
import { equipmentPlaceParent } from "./equipmentChoices";
import { equipmentRoomDifferences, type RoomDifference } from "./roomDifferences";

export interface EquipmentListRow {
  searchNames?: EquipmentSearchNames;
  id: string;
  name: string;
  category: AssetCategory;
  houseSymbol: PlacementSymbol | null;
  houseLink?: { href: string; kind: "equipment" | "room" };
  roomDifference?: RoomDifference;
  missingInstallation?: { precision: "unknown" | null };
  updatedAtMs: number;
  status: AssetStatus;
  manufacturer: string | null;
  modelName: string | null;
  modelCode?: string;
  productCode?: string | null;
  isVirtual: boolean;
  locationId: string | null;
  /** The effective location is a verified room that can be offered for system coverage. */
  canCoverRoom?: boolean;
  locationName: string | null;
  mappedKind: "room" | "floor" | null;
  /** `floor > room` trail, for grouping. */
  locationPath: string | null;
  /** Worst link state among this asset's links, or null when it has none (the normal case). */
  linkState: HaLinkState | null;
  linkCount: number;
  battery: BatteryDisplay | null;
  openTaskCount: number;
  /** Calendar work needing attention and open condition alerts, as on Today and Systems. */
  overdueTaskCount: number;
  dueTask?: { id: string; title: string };
}

/** Shared by the directory and the final check under the write lock. Keep all existing
 * dates, including legacy exact days without a precision and dates hidden as unknown. */
export function missingInstallation(row: Pick<typeof asset.$inferSelect,
  "installedOn" | "installedOnPrecision" | "status" | "isVirtual" | "category" | "replacedByAssetId" | "removedOn"
>): EquipmentListRow["missingInstallation"] {
  if (row.status !== "installed" || row.isVirtual || row.category === "software" ||
      row.replacedByAssetId !== null || row.removedOn !== null || row.installedOn !== null) return;
  if (row.installedOnPrecision === null || row.installedOnPrecision === "unknown") {
    return { precision: row.installedOnPrecision };
  }
}

export interface EquipmentGroup {
  locationId: string | null;
  locationName: string;
  rows: EquipmentListRow[];
}

export interface EquipmentListResult {
  groups: EquipmentGroup[];
  total: number;
  /** True when there is no equipment at all. */
  isEmpty: boolean;
}

/** Show missing connections first, then live links ahead of historical ones. */
const LINK_STATE_SEVERITY: Record<HaLinkState, number> = {
  missing: 4,
  renamed: 3,
  replaced: 2,
  retired: 1,
  active: 3,
};

export interface ListEquipmentOptions {
  nowMs: number;
  today?: LocalDate;
  batteryThresholdPct: number;
  batteryStaleHours: number;
  /** Include units that were replaced or retired. Off by default: the list is about what is here. */
  includeHistoric?: boolean;
  /** Scope live readings, tasks and rows to the requested place and its children. */
  locationIds?: string[];
  /** A floor marker alone does not establish that the unit is inside its associated building. */
  buildingScope?: boolean;
}

/**
 * `/equipment`, grouped by location.
 *
 * Battery comes from the canonical battery entity reached through the asset's `battery_level`
 * link, and it is `null` when there is no such link — a piece of equipment with no battery is not
 * a piece of equipment at 0 %.
 */
export function listEquipment(tx: Db, options: ListEquipmentOptions): EquipmentListResult {
  const rows = tx
    .select({
      id: asset.id,
      name: asset.name,
      category: asset.category,
      updatedAtMs: asset.updatedAtMs,
      status: asset.status,
      installedOn: asset.installedOn,
      installedOnPrecision: asset.installedOnPrecision,
      removedOn: asset.removedOn,
      replacedByAssetId: asset.replacedByAssetId,
      manufacturer: asset.manufacturer,
      modelName: asset.modelName,
      productCode: asset.productCode,
      isVirtual: asset.isVirtual,
      assignedLocationId: asset.locationId,
      locationId: location.id,
      locationName: location.name,
      locationKind: location.kind,
      parentName: equipmentPlaceParent.name,
    })
    .from(asset)
    .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
    .leftJoin(equipmentPlaceParent, eq(equipmentPlaceParent.id, location.parentId))
    .where(and(
      options.includeHistoric === true
        ? undefined
        : and(isNull(asset.replacedByAssetId), inArray(asset.status, ["planned", "installed"])),
      options.locationIds ? inArray(location.id, options.locationIds) : undefined,
      options.buildingScope ? or(isNotNull(asset.locationId), ne(location.kind, "floor")) : undefined,
    ))
    .orderBy(asc(location.name), asc(asset.name))
    .all();

  if (rows.length === 0) return { groups: [], total: 0, isEmpty: true };

  const names = equipmentSearchNames(tx, true);
  const products = reportedProducts(tx);
  const assetIds = rows.map((row) => row.id);
  const { symbols: houseSymbols, destinations } = equipmentHouseData(tx, assetIds);
  const differences = equipmentRoomDifferences(tx, rows.filter(row =>
    row.assignedLocationId && row.locationKind === "room" && destinations.get(row.id)?.selection.kind === "equipment"
  ).map(row => row.id));
  // Match systemEquipmentOptions and its save-time check. An assigned room wins even
  // when the Locate link points to a marker in a different room.
  const roomIds = new Set(rows.flatMap(row =>
    row.locationId && row.locationKind === "room" ? [row.locationId] : []));
  const rooms = mappedHouseLocations(tx, [...roomIds]);

  // Link state and count per asset.
  const links = new Map<string, { worst: HaLinkState | null; count: number }>();
  const batteryLinks = new Map<string, string>();
  for (const link of tx
    .select({
      assetId: assetHaLink.assetId,
      role: assetHaLink.role,
      linkState: assetHaLink.linkState,
      registryId: haEntity.registryId,
    })
    .from(assetHaLink)
    .leftJoin(haEntity, eq(haEntity.registryId, assetHaLink.haEntityRegistryId))
    .where(inArray(assetHaLink.assetId, assetIds))
    .all()) {
    const current = links.get(link.assetId) ?? { worst: null, count: 0 };
    current.count += 1;
    if (
      current.worst === null ||
      LINK_STATE_SEVERITY[link.linkState] > LINK_STATE_SEVERITY[current.worst]
    ) {
      current.worst = link.linkState;
    }
    links.set(link.assetId, current);
    if (link.role === "battery_level" && link.registryId !== null && (link.linkState === "active" || link.linkState === "renamed")) {
      batteryLinks.set(link.assetId, link.registryId);
    }
  }

  const registryIds = [...batteryLinks.values()];
  const states = new Map<string, { state: string; lastUpdatedMs: number; isStale: boolean }>();
  if (registryIds.length > 0) {
    for (const row of tx
      .select({
        registryId: haEntity.registryId,
        domain: haEntity.domain, ...batteryReadingMetadata(),
        state: haEntityState.state,
        lastUpdatedMs: haEntityState.lastUpdatedMs,
        isStale: conditionSignal.isStale,
      })
      .from(haEntityState)
      // A cached address can be reassigned to different hardware between registry and state syncs.
      .innerJoin(haEntity, and(eq(haEntity.registryId, haEntityState.registryId),
        eq(haEntity.entityId, haEntityState.entityId), isNull(haEntity.removedAtMs)))
      .leftJoin(conditionSignal, eq(conditionSignal.haEntityRegistryId, haEntityState.registryId))
      .where(inArray(haEntityState.registryId, registryIds))
      .all()) {
      if (!isBatteryPercentage(row)) continue;
      states.set(row.registryId, {
        state: row.state,
        lastUpdatedMs: row.lastUpdatedMs,
        isStale: row.isStale ?? false,
      });
    }
  }

  // The worker marks tasks due at reminder time. The household day starts earlier.
  const today = options.today ?? householdToday(tx, options.nowMs);
  const tasks = new Map<string, { open: number; attention: number; single: EquipmentListRow["dueTask"] }>();
  const task = maintenanceOccurrence;
  for (const row of tx
    .select({
      id: task.id, title: task.title, assetId: task.assetId,
      source: task.source, status: task.status, dueDate: task.dueDate, priority: task.priority,
      assignmentMode: task.assignmentMode, assigneeUserId: task.assigneeUserId,
      blockedReason: task.blockedReason, serviceBookingId: task.serviceBookingId,
    })
    .from(task)
    .where(and(inArray(task.assetId, assetIds), inArray(task.status, ["pending", "due"])))
    .all()) {
    if (row.assetId === null) continue;
    const current = tasks.get(row.assetId) ?? { open: 0, attention: 0, single: undefined };
    current.open++;
    const section = sectionFor(row, today);
    if (section === "needs_attention" || section === "condition") {
      current.attention++;
      current.single = current.attention === 1 ? { id: row.id, title: row.title } : undefined;
    }
    tasks.set(row.assetId, current);
  }

  const listRows: EquipmentListRow[] = rows.map((row) => {
    const reported = products.get(row.id);
    const destination = destinations.get(row.id);
    const mappedKind = row.assignedLocationId === null && (row.locationKind === "room" || row.locationKind === "floor")
      ? row.locationKind : null;
    const registryId = batteryLinks.get(row.id);
    const reading = registryId === undefined ? undefined : states.get(registryId);
    const link = links.get(row.id);
    const work = tasks.get(row.id);
    const parentName = row.parentName;
    return {
      id: row.id,
      searchNames: names.get(row.id),
      name: row.name,
      category: row.category,
      houseSymbol: houseSymbols.get(row.id) ?? null,
      houseLink: destination && { href: destination.href, kind: destination.selection.kind },
      roomDifference: differences.get(row.id),
      missingInstallation: missingInstallation(row),
      updatedAtMs: row.updatedAtMs,
      status: row.status,
      manufacturer: row.manufacturer || reported?.manufacturer || null,
      modelName: row.modelName || reported?.modelName || null,
      modelCode: reported?.modelCode,
      productCode: row.productCode,
      isVirtual: row.isVirtual,
      locationId: row.locationId,
      canCoverRoom: row.status === "installed" && !row.replacedByAssetId && !row.isVirtual && row.category !== "software" &&
        row.locationId && rooms.get(row.locationId)?.selection.kind === "room" ? true : undefined,
      locationName: row.locationName,
      mappedKind,
      locationPath:
        row.locationName === null
          ? null
          : parentName === null || mappedKind === "floor"
            ? row.locationName
            : `${parentName} · ${row.locationName}`,
      linkState: link?.worst === "renamed" ? "active" : link?.worst ?? null,
      linkCount: link?.count ?? 0,
      battery:
        registryId === undefined
          ? null
          : batteryDisplay({
              rawState: reading?.state ?? null,
              lastUpdatedMs: reading?.lastUpdatedMs ?? null,
              isStale: reading?.isStale,
              thresholdPct: options.batteryThresholdPct,
              staleHours: options.batteryStaleHours,
              nowMs: options.nowMs,
            }),
      openTaskCount: work?.open ?? 0,
      overdueTaskCount: work?.attention ?? 0,
      dueTask: work?.single,
    };
  });

  const byLocation = new Map<string, EquipmentGroup>();
  for (const row of listRows) {
    const key = row.locationId ?? "";
    const group = byLocation.get(key) ?? {
      locationId: row.locationId,
      locationName: row.locationName ?? "No location",
      rows: [],
    };
    group.rows.push(row);
    byLocation.set(key, group);
  }

  const groups = [...byLocation.values()].sort((a, b) => {
    // "No location" last: it is the group that needs a decision, not the one you browse.
    if (a.locationId === null) return 1;
    if (b.locationId === null) return -1;
    return a.locationName.localeCompare(b.locationName);
  });

  return { groups, total: listRows.length, isEmpty: false };
}

/** Locations for the equipment form and the systems editor. */
export function listLocationOptions(
  tx: Db,
): { id: string; name: string; kind: string; parentName: string | null }[] {
  const rows = tx.select().from(location).orderBy(asc(location.sortOrder), asc(location.name)).all();
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    parentName: row.parentId === null ? null : (names.get(row.parentId) ?? null),
  }));
}
