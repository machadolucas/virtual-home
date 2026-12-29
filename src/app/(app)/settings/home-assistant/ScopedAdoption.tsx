"use client";

import { Button } from "@/ui";
import { adoptionPicks } from "./adoptionGroups";
import type { AdoptionRoomOption } from "./AdoptionRoom";
import type { BrowserDevice, BrowserEntity, Choice } from "./RegistryBrowser";
import { reviewLimit, scopedAdoption, type ReviewKind } from "./scopedAdoptionGroups";

export function ScopedAdoption({ devices, targetIds, destination, rooms, entities, review }: {
  devices: ReadonlyMap<string, BrowserDevice>;
  targetIds: ReadonlySet<string>;
  destination?: Choice;
  rooms: readonly AdoptionRoomOption[];
  entities: Record<string, BrowserEntity[]>;
  review: (picks: ReturnType<typeof adoptionPicks>) => void;
}) {
  const room = destination && rooms.find(option => option.value === destination.value);
  if (destination && !room) return null;
  const groups = scopedAdoption(devices.values(), targetIds, destination?.value);
  const { ready, match, place, check } = groups;
  const unplaced = rooms.length ? place.length : 0;
  if (!ready.length && !match.length && !unplaced && !check) return null;

  function start(status: ReviewKind) {
    const devices = groups[status].slice(0, reviewLimit(status));
    const placement = status === "place" && room ? { value: room.value, reviewKey: room.reviewKey } : undefined;
    review(adoptionPicks({ devices, status, placement }, entities));
  }
  const limit = reviewLimit("ready");
  const placeLimit = reviewLimit("place");
  const readyOnly = ready.length > 0 && !match.length && !unplaced && !check;
  const commonId = readyOnly && ready.every(device => device.suggestedLocationId === ready[0]!.suggestedLocationId)
    ? ready[0]!.suggestedLocationId : undefined;
  const common = room ?? (commonId ? rooms.find(option => option.value === commonId) : undefined);
  const size = "h-auto! min-h-11 max-w-full whitespace-normal! wrap-anywhere py-1.5 sm:min-h-9";
  return <section aria-label="Guided review"
    className="flex flex-wrap items-center gap-2 rounded-lg bg-accent-soft p-2 text-sm">
    <p className="min-w-0 grow basis-28 wrap-anywhere px-1 text-xs text-ink-2">
      {common ? <><strong className="block text-sm text-ink">{common.label}</strong>{common.hint}</>
        : readyOnly ? <strong>Using confirmed rooms</strong> : <strong>In these results</strong>}
      {ready.length > 0 && !common && !readyOnly && " · Ready devices use confirmed rooms"}
      {check > 0 && ` · ${check} to check individually`}
    </p>
    {ready.length > 0 && <Button variant="primary" className={size} onClick={() => start("ready")}>
      Review {ready.length > limit ? `first ${limit} of ${ready.length}` : ready.length}{readyOnly ? "" : " ready"} {ready.length === 1 ? "device" : "devices"}
    </Button>}
    {match.length > 0 && <Button className={size} onClick={() => start("match")}>
      Check {match.length > limit ? `first ${limit} of ${match.length}` : match.length} {match.length === 1 ? "match" : "matches"}
    </Button>}
    {unplaced > placeLimit
      ? <p className="px-1 text-xs text-ink-2">{unplaced} unplaced. Narrow to {placeLimit} or fewer to choose one room.</p>
      : unplaced > 0 && <Button className={size} onClick={() => start("place")}>
        {room ? `Review ${unplaced} unplaced for ${room.label}` : `Choose room for ${unplaced}`}
      </Button>}
  </section>;
}
