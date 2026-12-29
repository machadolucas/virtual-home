import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db/client";
import { haDevice, location } from "@/db/schema";
import { duplicateReferences } from "@/features/projects/routeReferences";
import { normaliseSearchText } from "@/features/search/terms";
import { mappedHouseLocations } from "../houseLocations";
import { adoptionIndex } from "./adoption";
import { ignoredImportDevices, importCatalog, importOwners, importReadings, importReviewKey, possibleEquipment } from "./importReview";
import { areaMatchReview, listMappingLocations } from "./mappings";
import { readAreaMappings } from "./registry";

type Placement = { value: string; reviewKey: string };
type ReviewedDevice = { deviceId: string; deviceKey: string };
type Blocked = { deviceId: string; reason: "changed" | "check" };

/** Reuse the room picker keys, including the parent. Hide ambiguous room/floor pairs and
 * stale model locations while keeping local rooms available without a house model. */
export function adoptionRooms(tx: Db) {
  const parent = alias(location, "room_parent");
  const rooms = tx.select({ id: location.id, revision: location.modelRevisionId, node: location.modelNodeId })
    .from(location).innerJoin(parent, eq(parent.id, location.parentId))
    .where(and(eq(location.kind, "room"), eq(location.needsReconciliation, false),
      eq(parent.needsReconciliation, false))).all();
  const modeled = rooms.filter(row => row.revision !== null || row.node !== null).map(row => row.id);
  const mapped = mappedHouseLocations(tx, modeled);
  const eligible = rooms.filter(row => (row.revision === null && row.node === null) || mapped.has(row.id));
  if (!eligible.length) return [];
  const options = listMappingLocations(tx, eligible.map(row => row.id));
  const text = (value: string) => normaliseSearchText(value).replace(/\s+/gu, " ");
  const key = (room: { label: string; hint: string }) => JSON.stringify([text(room.label), text(room.hint)]);
  const counts = new Map<string, number>();
  for (const room of options) counts.set(key(room), (counts.get(key(room)) ?? 0) + 1);
  return options.flatMap(({ value, reviewKey, label, hint }) =>
    label.trim() && counts.get(key({ label, hint })) === 1 ? [{ value, reviewKey, label, hint }] : []);
}

/** Keep the wider one-time room picker intact. Permanent matches can only use free rooms. */
export function areaMatchOptions(tx: Db, rooms = adoptionRooms(tx)) {
  const { areas, occupied } = areaMatchReview(tx);
  const available = areas.filter(area => area.existing?.source !== "confirmed");
  const normalise = (value: string) => normaliseSearchText(value).replace(/\s+/gu, " ");
  const references = duplicateReferences(available.map(({ haId, label, hint }) => ({ id: haId, label, hint })),
    area => JSON.stringify([normalise(area.label), normalise(area.hint)]));
  return {
    areas: available.map(({ haId, label, hint, sourceKey, decisionKey }) => ({
      haId, label, hint: [hint, references.get(haId)].filter(Boolean).join(" · "), sourceKey, decisionKey,
    })),
    rooms: rooms.filter(room => !occupied.has(room.value)),
  };
}

/** One snapshot per chunk, shared by ordinary imports, one-time placement and the preview. */
export function readImportBatch(tx: Db, ids: string[]) {
  const catalog = importCatalog(tx);
  return {
    catalog, mappings: readAreaMappings(tx), owners: importOwners(tx, ids),
    ignoredDevices: ignoredImportDevices(tx), possibleByDevice: possibleEquipment(tx, catalog),
    readings: importReadings(tx, ids),
    devices: new Map(tx.select().from(haDevice).where(inArray(haDevice.deviceId, ids)).all()
      .map(row => [row.deviceId, row])),
  };
}

export function currentAdoptionRoom(tx: Db, reviewed: Placement) {
  return adoptionRooms(tx).some(room => room.value === reviewed.value && room.reviewKey === reviewed.reviewKey);
}

/** A one-time placement changes only how conflicts are checked. Never turn it into an HA
 * mapping, a match hint or a decision to link to a unit that happens to be in the room. */
export function checkAdoptionRoom(tx: Db, placement: Placement, rows: ReviewedDevice[],
  batch = readImportBatch(tx, rows.map(row => row.deviceId))) {
  if (!currentAdoptionRoom(tx, placement)) return null;
  const { catalog, devices, mappings, readings, ignoredDevices, owners, possibleByDevice } = batch;
  // Exclude stale rows from the projection itself. For instance, an intervening import may
  // have linked one of the selected devices. Its proposed room cannot vouch for a sibling.
  const selected = new Set<string>();
  for (const { deviceId, deviceKey } of rows) {
    const device = devices.get(deviceId);
    if (!device || ignoredDevices.has(deviceId) || owners.has(deviceId) || possibleByDevice.has(deviceId)
      || (device.areaId !== null && mappings.get(device.areaId)?.source === "confirmed")
      || deviceKey !== importReviewKey(device, [], readings)) continue;
    selected.add(deviceId);
  }
  // Move the selected names as well as their products in the in-memory projection. Leaving
  // their unplaced names in the index would flag every device as a duplicate of itself.
  const projected = {
    units: catalog.units,
    devices: catalog.devices.map(device => selected.has(device.id) && device.roomId === null
      ? { ...device, roomId: placement.value } : device),
  };
  const classify = adoptionIndex(tx, projected, readings, [...selected]);
  const blocked: Blocked[] = [];
  for (const { deviceId } of rows) {
    const status = selected.has(deviceId) ? classify(deviceId) : undefined;
    if (status !== "ready") blocked.push({ deviceId, reason: status === "check" ? "check" : "changed" });
  }
  return { blocked };
}
