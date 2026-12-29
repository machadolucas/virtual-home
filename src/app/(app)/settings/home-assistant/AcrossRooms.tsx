"use client";

import { ChevronDown, ChevronRight } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { duplicateReferences } from "@/features/projects/routeReferences";
import { Button, Checkbox } from "@/ui";
import { acrossRoomGroups, adoptionPicks, type AcrossRoomGroup, type AdoptionBatch } from "./adoptionGroups";
import { deviceTitle, type PickedDevice } from "./importBatch";
import type { BrowserEntity } from "./RegistryBrowser";

type Picks = Map<string, PickedDevice>;
type Draft = { group: AcrossRoomGroup; picks: Picks };
const touch = "min-h-11 sm:min-h-9";
const rowTarget = "relative flex-1 [&_button]:relative [&_button]:z-10 [&_label]:after:absolute [&_label]:after:inset-0";

function RoomChoices({ draft: { group, picks }, review, cancel }: {
  draft: Draft; review: (picks: Picks) => void; cancel: () => void;
}) {
  const { rooms, type, count } = group;
  const large = count > SYSTEM_MEMBER_LIMIT;
  const [checked, setChecked] = useState(() => new Set<string>(large ? [] : picks.keys()));
  const [expanded, setExpanded] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus(); }, []);
  const references = useMemo(() => duplicateReferences(rooms, room =>
    JSON.stringify([room.name, room.area])), [rooms]);
  function choose(ids: string[], add: boolean) {
    const next = new Set(checked);
    for (const id of ids) {
      if (add) next.add(id);
      else next.delete(id);
    }
    if (next.size <= SYSTEM_MEMBER_LIMIT) setChecked(next);
  }
  return <div className="space-y-1">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <h4 tabIndex={-1} ref={heading} className="scroll-mt-24 text-sm font-medium">Choose rooms for {type}</h4>
      <Button variant="ghost" size="sm" className={touch} onClick={cancel}>Cancel</Button>
    </div>
    {large && <p className="text-xs text-ink-2">Choose up to {SYSTEM_MEMBER_LIMIT} devices. Open a room to pick individual devices.</p>}
    <ul className="max-h-[min(42dvh,20rem)] divide-y divide-line overflow-y-auto rounded-md border border-line bg-surface px-2">
      {rooms.map(room => {
        const ids = room.devices.map(device => device.deviceId);
        const selected = ids.filter(id => checked.has(id)).length;
        const open = expanded === room.id;
        const name = [room.name, room.area, references.get(room.id)].filter(Boolean).join(" · ");
        return <li key={room.id} className="min-w-0 [overflow-wrap:anywhere]">
          <div className="flex items-center gap-1">
            <Checkbox className={rowTarget} checked={selected === ids.length ? true : selected ? "indeterminate" : false}
              label={name} disabled={checked.size + ids.length - selected > SYSTEM_MEMBER_LIMIT}
              onCheckedChange={value => choose(ids, value === true)} />
            <button type="button" className="flex min-h-11 shrink-0 items-center gap-1 px-2 text-xs font-medium text-accent-text"
              aria-expanded={open} aria-label={`Choose devices in ${name} · ${selected} of ${ids.length}`}
              onClick={() => setExpanded(open ? undefined : room.id)}>
              {selected} of {ids.length}
              <ChevronDown aria-hidden="true" className={open ? "size-4 rotate-180" : "size-4"} />
            </button>
          </div>
          {open && <ul className="pl-4">{room.devices.map(device => <li key={device.deviceId}>
            <Checkbox className={rowTarget} checked={checked.has(device.deviceId)}
              label={<>{deviceTitle(device)}<span className="sr-only"> · {picks.get(device.deviceId)?.reference}</span></>}
              hint={picks.get(device.deviceId)?.reference}
              disabled={!checked.has(device.deviceId) && checked.size >= SYSTEM_MEMBER_LIMIT}
              onCheckedChange={value => choose([device.deviceId], value === true)} />
          </li>)}</ul>}
        </li>;
      })}
    </ul>
    <div className="flex flex-wrap items-center justify-between gap-1 pt-1">
      {large || checked.size === count ? <Button variant="ghost" size="sm" className={touch}
        disabled={!checked.size} onClick={() => setChecked(new Set())}>Clear all</Button>
        : <Button variant="ghost" size="sm" className={touch} onClick={() => setChecked(new Set(picks.keys()))}>Select all {count}</Button>}
      <Button className={touch} size="sm" variant="primary" aria-haspopup="dialog" disabled={!checked.size}
        onClick={() => review(new Map([...picks].filter(([id]) => checked.has(id))))}>
        Review {checked.size} {checked.size === 1 ? "device" : "devices"}
      </Button>
    </div>
  </div>;
}

/** One direct review per type. Freeze a narrower choice so a refresh cannot add
 * new devices to checked rooms. The normal import review handles changed units. */
export function AcrossRooms({ batches, entities, review }: {
  batches: readonly AdoptionBatch[]; entities: Record<string, BrowserEntity[]>; review: (picks: Picks) => void;
}) {
  const groups = useMemo(() => acrossRoomGroups(batches), [batches]);
  const [draft, setDraft] = useState<Draft>();
  const opener = useRef<HTMLButtonElement>(null);
  function choose(group: AcrossRoomGroup, trigger: HTMLButtonElement, direct: boolean) {
    const picks = adoptionPicks({ status: "ready", devices: group.rooms.flatMap(room => room.devices) }, entities);
    if (direct) return review(picks);
    opener.current = trigger;
    setDraft({ group, picks });
  }
  if (!groups.length && !draft) return null;
  return <div role="group" aria-label="Across rooms" className="border-b border-line py-2">
    {draft && <RoomChoices draft={draft} review={review} cancel={() => {
      setDraft(undefined);
      requestAnimationFrame(() => opener.current?.focus());
    }} />}
    <div hidden={!!draft}>
      <p className="mb-1 text-xs font-medium text-ink-2">Across rooms · Ready devices only</p>
      <div className="flex flex-wrap gap-2">
        {groups.map(group => {
          const { type, rooms, count } = group;
          const direct = count <= SYSTEM_MEMBER_LIMIT;
          return <div key={type} className="flex max-w-full items-stretch rounded-md border border-line bg-surface text-accent-text">
            <button type="button" aria-haspopup={direct ? "dialog" : undefined}
              aria-label={`${direct ? "Review" : "Choose"} ${type} across ${rooms.length} rooms · ${count} devices`}
              className="flex min-h-11 min-w-0 flex-wrap items-center gap-x-1.5 rounded-md px-2 py-1 text-sm font-medium hover:bg-surface-2 sm:min-h-9"
              onClick={event => choose(group, event.currentTarget, direct)}>
              {type} <span className="text-xs font-normal text-ink-2">{count} in {rooms.length} rooms</span>
              <ChevronRight className="size-4" aria-hidden="true" />
            </button>
            {direct && <button type="button" className="grid min-w-11 place-items-center rounded-r-md border-l border-line hover:bg-surface-2 sm:min-w-9"
              aria-label={`Choose rooms for ${type}`} title={`Choose rooms for ${type}`}
              onClick={event => choose(group, event.currentTarget, false)}>
              <ChevronDown className="size-4" aria-hidden="true" />
            </button>}
          </div>;
        })}
      </div>
    </div>
  </div>;
}
