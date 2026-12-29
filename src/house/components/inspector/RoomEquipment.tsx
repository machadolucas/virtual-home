"use client";

import Link from "next/link";
import { useId, useMemo } from "react";
import { useHouseRuntime, useHouseStore, useShallow } from "@/house/hooks/useHouseStore";
import type { Placement, RoomId } from "@/house/model/types";
import type { PlaceableEquipment, RoomEquipmentAssignment } from "@/house/store/dataApi";
import { setPanelCollapsed } from "@/house/hooks/usePanelLayout";
import { requestCatalogPlacement } from "../edit/startPlacement";
import { framePlacedEquipment } from "../equipmentFrame";

interface RoomEquipmentRow {
  id: string;
  name: string;
  placementId: string | null;
  placeable?: PlaceableEquipment;
}

function overview(
  roomId: RoomId,
  placements: readonly Placement[],
  assignments: readonly RoomEquipmentAssignment[],
  available: readonly PlaceableEquipment[],
): RoomEquipmentRow[] {
  const currentBodies = placements.filter(placement => placement.isCurrentPlacement && placement.placementKind === "body");
  const withBody = new Set(currentBodies.map(placement => placement.equipmentId));
  const inRoom = new Map<string, RoomEquipmentRow>();
  for (const placement of currentBodies) {
    if (placement.roomId === roomId && placement.symbol !== "tree")
      inRoom.set(placement.equipmentId, { id: placement.equipmentId, name: placement.name, placementId: placement.id });
  }
  const placeable = new Map(available.map(item => [item.assetId, item]));
  for (const item of assignments) {
    if (item.roomId === roomId && !withBody.has(item.assetId))
      inRoom.set(item.assetId, { id: item.assetId, name: item.name, placementId: null, placeable: placeable.get(item.assetId) });
  }
  return [...inRoom.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function RoomEquipment({ roomId }: { roomId: RoomId }) {
  const runtime = useHouseRuntime();
  const headingId = useId();
  const { placements, assignments, available, busy, fingerprint, load } = useHouseStore(useShallow(state => ({
    placements: state.placements,
    assignments: state.roomAssignments,
    available: state.placeable,
    busy: state.editorSaving || state.editing?.placementId === null,
    fingerprint: state.fingerprint,
    load: state.roomEquipmentLoad,
  })));
  const status = load && load.fingerprint === fingerprint ? load.status : null;
  const rows = useMemo(() => status ? overview(roomId, placements, assignments, status === "ready" ? available : []) : [],
    [roomId, placements, assignments, available, status]);

  return (
    <section aria-labelledby={headingId} className="space-y-1">
      <h3 id={headingId} className="text-sm font-semibold text-ink">Equipment in this room</h3>
      {status === null && <p role="status" className="text-xs text-ink-3">Loading room equipment…</p>}
      {status === "partial" && <p role="status" className="text-xs text-ink-2">Some equipment could not be loaded.</p>}
      {status === "ready" && rows.length === 0 && <p className="text-xs text-ink-3">No current equipment linked to this room.</p>}
      {rows.length > 0 && (
        <ul className="divide-y divide-line rounded-md border border-line">
          {rows.map(({ id, name, placementId, placeable }) => (
            <li key={id} className="flex flex-wrap items-center justify-between gap-x-3 px-2.5 py-1">
              <div className="min-w-0 flex-1 basis-24">
                <Link
                  href={`/equipment/${encodeURIComponent(id)}`}
                  scroll={false}
                  prefetch={false}
                  aria-describedby={placementId ? undefined : `${headingId}-${id}-unplaced`}
                  className="flex min-h-11 items-center rounded-sm text-sm font-medium text-accent-text underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
                </Link>
                {!placementId && <p id={`${headingId}-${id}-unplaced`} className="pb-2 text-xs text-ink-3">No current model position</p>}
              </div>
              {placementId ? (
                <button
                  type="button"
                  aria-label={`Select in model: ${name}`}
                  className="inline-flex min-h-11 shrink-0 items-center rounded-sm text-left text-xs text-ink-2 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring md:min-h-8"
                  onClick={(event) => {
                    const details = event.currentTarget.closest<HTMLElement>('[aria-label="Selected item details"]');
                    void framePlacedEquipment(runtime, placementId, { onInspect: () => details?.focus() });
                  }}
                >
                  Select in model
                </button>
              ) : placeable ? (
                <button type="button" disabled={busy} aria-label={`Place ${name} in this room`}
                  className="inline-flex min-h-11 items-center rounded-sm px-1 text-xs font-medium text-accent-text underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 md:min-h-8"
                  onClick={async () => {
                    if (await requestCatalogPlacement(runtime, placeable, roomId)) setPanelCollapsed("tree", false);
                  }}>
                  Place
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
