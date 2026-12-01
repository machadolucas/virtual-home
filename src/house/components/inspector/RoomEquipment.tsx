"use client";

import Link from "next/link";
import { useId, useMemo } from "react";
import { useHouseRuntime, useHouseStore, useShallow } from "@/house/hooks/useHouseStore";
import type { Placement, RoomId } from "@/house/model/types";
import type { RoomEquipmentAssignment } from "@/house/store/dataApi";
import { requestEditSwitch } from "../edit/confirmSwitch";

interface RoomEquipmentRow {
  id: string;
  name: string;
  placementId: string | null;
}

function overview(
  roomId: RoomId,
  placements: readonly Placement[],
  assignments: readonly RoomEquipmentAssignment[],
): RoomEquipmentRow[] {
  const currentBodies = placements.filter(placement => placement.isCurrentPlacement && placement.placementKind === "body");
  const withBody = new Set(currentBodies.map(placement => placement.equipmentId));
  const inRoom = new Map<string, RoomEquipmentRow>();
  for (const placement of currentBodies) {
    if (placement.roomId === roomId && placement.symbol !== "tree")
      inRoom.set(placement.equipmentId, { id: placement.equipmentId, name: placement.name, placementId: placement.id });
  }
  for (const item of assignments) {
    if (item.roomId === roomId && !withBody.has(item.assetId))
      inRoom.set(item.assetId, { id: item.assetId, name: item.name, placementId: null });
  }
  return [...inRoom.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function RoomEquipment({ roomId }: { roomId: RoomId }) {
  const runtime = useHouseRuntime();
  const headingId = useId();
  const { placements, assignments, fingerprint, load } = useHouseStore(useShallow(state => ({
    placements: state.placements,
    assignments: state.roomAssignments,
    fingerprint: state.fingerprint,
    load: state.roomEquipmentLoad,
  })));
  const status = load && load.fingerprint === fingerprint ? load.status : null;
  const rows = useMemo(() => status ? overview(roomId, placements, assignments) : [], [roomId, placements, assignments, status]);

  return (
    <section aria-labelledby={headingId} className="space-y-1">
      <h3 id={headingId} className="text-sm font-semibold text-ink">Equipment in this room</h3>
      {status === null && <p role="status" className="text-xs text-ink-3">Loading room equipment…</p>}
      {status === "partial" && <p role="status" className="text-xs text-ink-2">Some equipment could not be loaded.</p>}
      {status === "ready" && rows.length === 0 && <p className="text-xs text-ink-3">No current equipment linked to this room.</p>}
      {rows.length > 0 && (
        <ul className="divide-y divide-line rounded-md border border-line">
          {rows.map(({ id, name, placementId }) => (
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
                    void requestEditSwitch(runtime, () => {
                      runtime.select({ kind: "equipment", id: placementId }, { frame: true });
                      details?.focus();
                    });
                  }}
                >
                  Select in model
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
