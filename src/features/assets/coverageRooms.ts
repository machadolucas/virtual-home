import { SYSTEM_LOCATION_LIMIT, SYSTEM_MEMBER_LIMIT } from "./systemLimits";

type Source = { assetId: string; locationId: string };
type Selection = {
  memberAssetIds: string[];
  locationIds: string[];
  coverageSources?: Source[];
};

/** Compare the whole draft to the opened system, regardless of tab or picker filters.
 * Restoring saved IDs keeps every new choice and its original room evidence. */
export function systemRemovals(saved: Selection, draft: Selection) {
  const members = new Set(draft.memberAssetIds);
  const places = new Set(draft.locationIds);
  const units = saved.memberAssetIds.filter(id => !members.has(id));
  const locations = saved.locationIds.filter(id => !places.has(id));
  if (!units.length && !locations.length) return null;
  const excessUnits = Math.max(0, members.size + units.length - SYSTEM_MEMBER_LIMIT);
  const excessPlaces = Math.max(0, places.size + locations.length - SYSTEM_LOCATION_LIMIT);
  return {
    units: units.length, places: locations.length, excessUnits, excessPlaces,
    restored: excessUnits || excessPlaces ? null : {
      memberAssetIds: [...draft.memberAssetIds, ...units],
      locationIds: [...draft.locationIds, ...locations],
      coverageSources: draft.coverageSources,
    },
  };
}

/** Match on IDs even if labels repeat across floors. A manually selected place is
 * never turned into a suggestion, so undo cannot take it away. */
export function equipmentRooms(
  draft: Selection,
  assets: readonly { value: string; coverageRoomId?: string | null }[],
  places: readonly { value: string; label: string; hint: string }[],
) {
  const selected = new Set(draft.memberAssetIds);
  const known = new Set(places.map(place => place.value));
  const rooms = new Set(draft.locationIds);
  const sources = assets.flatMap(({ value, coverageRoomId }) =>
    selected.has(value) && coverageRoomId && known.has(coverageRoomId) && !rooms.has(coverageRoomId)
      ? [{ assetId: value, locationId: coverageRoomId }] : []);
  const added = new Set(sources.map(source => source.locationId));
  const labels = places.filter(place => added.has(place.value))
    .map(place => [place.label, place.hint].filter(Boolean).join(" · "));
  return {
    labels,
    tooMany: rooms.size + added.size > SYSTEM_LOCATION_LIMIT,
    selection: {
      locationIds: [...rooms, ...added],
      coverageSources: [...(draft.coverageSources ?? []), ...sources],
    },
  };
}

/** Use the frozen directory selection, including any units still checked outside the filter. */
export function directoryRooms(rows: readonly {
  id: string; locationId: string | null; locationPath: string | null; canCoverRoom?: boolean;
}[]) {
  const places = new Map<string, string>();
  const assets = rows.flatMap(row => {
    if (!row.canCoverRoom || !row.locationId || !row.locationPath) return [];
    places.set(row.locationId, row.locationPath);
    return [{ value: row.id, coverageRoomId: row.locationId }];
  });
  return equipmentRooms(
    { memberAssetIds: rows.map(row => row.id), locationIds: [] }, assets,
    [...places].map(([value, label]) => ({ value, label, hint: "" })),
  );
}

/** Only this draft's shortcuts depend on the selected units. Already saved coverage
 * and manually chosen rooms are independent, including when a member is removed. */
export function keepEquipmentRooms(draft: Selection, memberAssetIds: string[], undo = false) {
  const ids = new Set(memberAssetIds);
  const before = draft.coverageSources ?? [];
  const coverageSources = before.filter(row => !undo && ids.has(row.assetId));
  const removed = new Set(before.map(row => row.locationId));
  for (const source of coverageSources) removed.delete(source.locationId);
  return { memberAssetIds, coverageSources, locationIds: draft.locationIds.filter(id => !removed.has(id)) };
}
