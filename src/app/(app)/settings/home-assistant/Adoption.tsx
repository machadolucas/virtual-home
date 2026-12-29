"use client";

import { Camera, ChevronDown, ChevronRight, Fan, HousePlus, Lightbulb, LockKeyhole, Network, Radio, ToggleRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { Button, Checkbox, Input } from "@/ui";
import { adoptionGroups, adoptionPicks, type AdoptionBatch } from "./adoptionGroups";
import { AreaMatching, type AreaMatches } from "./AreaMatching";
import { AcrossRooms } from "./AcrossRooms";
import type { ImportTarget } from "./importTargets";
import { deviceReference, deviceTitle, type PickedDevice } from "./importBatch";
import type { BrowserDevice, BrowserEntity, BrowserFloor, OpenDevice } from "./RegistryBrowser";

const icons = { Lighting: Lightbulb, Climate: Fan, Switches: ToggleRight, Cameras: Camera,
  Sensors: Radio, Locks: LockKeyhole, Equipment: HousePlus, "Possible matches": Network };
const tabs = [["rooms", "By room"], ["check", "Check links"], ["place", "Choose room"]] as const;
type Tab = typeof tabs[number][0];
export type SuggestionScope = { expanded: boolean; recent?: ReadonlyMap<string, string> };

type Actions = {
  entities: Record<string, BrowserEntity[]>;
  review: (picks: Map<string, PickedDevice>) => void;
  openDevice: OpenDevice;
  canLink: boolean;
  canPlace: boolean;
};

function Batch({ batch, featured, review, entities }: Pick<Actions, "review" | "entities"> & {
  batch: AdoptionBatch; featured?: boolean;
}) {
  const count = batch.devices.length;
  const Icon = icons[batch.type as keyof typeof icons] ?? HousePlus;
  const label = count === 1 ? deviceTitle(batch.devices[0]!) : batch.type;
  const caption = batch.status === "match" ? "Check each match before linking"
    : count === 1 ? "Confirmed room" : `${count} devices · Confirmed room`;
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2">
    <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-line bg-paper text-accent-text">
      <Icon aria-hidden="true" className="size-5" />
    </span>
    <div className="min-w-0 flex-1 basis-40 [overflow-wrap:anywhere]">
      <p className="text-sm font-semibold text-ink">{batch.name} <span className="font-normal text-ink-2">· {label}</span></p>
      <p className="text-xs leading-5 text-ink-2">{[batch.area, caption].filter(Boolean).join(" · ")}</p>
    </div>
    <Button size="sm" variant={featured ? "primary" : "secondary"} aria-haspopup="dialog"
      aria-label={`Review ${count} ${count === 1 ? "device" : "devices"} in ${batch.name} · ${label}${count > 1 ? " · " + deviceTitle(batch.devices[0]!) : ""}`}
      className="min-h-11 max-sm:w-full sm:min-h-9" iconTrailing={<ChevronRight aria-hidden="true" />}
      onClick={() => review(adoptionPicks(batch, entities))}>
      Review {count === 1 ? "device" : `${count} devices`}
    </Button>
  </div>;
}

function Manual({ devices, kind, entities, canLink, openDevice, review, canPlace, picked, setPicked }: Actions & {
  devices: BrowserDevice[]; kind: "check" | "place";
  picked: Set<string>; setPicked: (next: Set<string>) => void;
}) {
  const [query, setQuery] = useState("");
  const choosing = canPlace && kind === "place";
  const terms = searchTerms(query);
  const rows = devices.map(device => ({
    device, name: deviceTitle(device), reference: deviceReference(device, entities[device.deviceId] ?? []),
  })).filter(({ name, reference, device }) =>
    matchesSearchTerms(terms, [name, reference, device.manufacturer, device.model, device.areaName]));
  const selected = devices.filter(device => picked.has(device.deviceId));
  const shown = rows.filter(row => picked.has(row.device.deviceId)).length;
  const all = rows.length > 0 && shown === rows.length;
  const overLimit = !all && selected.length + rows.length - shown > 50;
  return <div className="space-y-2 pt-2">
    <p className="text-sm text-ink-2">{kind === "check"
      ? "Check for an existing unit, a missing link or a reading from a different room before adding equipment."
      : choosing ? "Select devices that belong in the same room. Check for duplicates together before saving."
      : "Choose a location when adding a unit, or link to equipment you already have."}</p>
    {devices.length > 6 && <Input type="search" aria-label="Find a suggested device"
      value={query} onChange={event => setQuery(event.target.value)} placeholder="Device, area, model or reading…" />}
    {!rows.length && <p role="status" className="text-sm">No matching devices in this group.</p>}
    {choosing && <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      {rows.length > 0 && (overLimit ? <span>Pick up to 50 at a time</span> :
        <Button size="sm" className="min-h-11 sm:min-h-9" variant="ghost" onClick={() => {
          const next = new Set(picked);
          for (const { device } of rows) {
            if (all) next.delete(device.deviceId);
            else next.add(device.deviceId);
          }
          setPicked(next);
        }}>{all ? "Deselect" : "Select"} {rows.length} shown</Button>)}
      {selected.length > shown && <span role="status" className="text-xs">{selected.length - shown} outside this search</span>}
      <Button variant="primary" size="sm" className="min-h-11 sm:min-h-9" aria-haspopup="dialog"
        disabled={!selected.length || selected.length > 50} onClick={() => review(adoptionPicks({ devices: selected, status: "place" }, entities))}>
        {selected.length ? `Choose room for ${selected.length}` : "Choose room"}
      </Button>
    </div>}
    <ul className="max-h-80 divide-y divide-line overflow-y-auto">
      {rows.map(({ device, name, reference }) => <li key={device.deviceId}
        className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 py-2 text-sm">
        <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
          {choosing ? <Checkbox checked={picked.has(device.deviceId)}
            disabled={selected.length >= 50 && !picked.has(device.deviceId)}
            label={<><span className="sr-only">Place </span>{name}<span className="sr-only"> · {reference}</span></>}
            hint={[device.areaName, device.manufacturer, device.model, reference].filter(Boolean).join(" · ")}
            onCheckedChange={checked => {
              const next = new Set(picked);
              if (checked === true) next.add(device.deviceId);
              else next.delete(device.deviceId);
              setPicked(next);
            }} /> : <>
            <p className="font-medium">{name}</p>
            <p className="text-xs text-ink-2">{[device.areaName, device.manufacturer, device.model, reference].filter(Boolean).join(" · ")}</p>
          </>}
        </div>
        <div className="flex flex-wrap gap-1">
          {canLink && <Button variant={kind === "check" ? "secondary" : "ghost"} size="sm" className="min-h-11 sm:min-h-9"
            aria-label={`Check equipment for ${name} · ${reference}`} aria-haspopup="dialog"
            onClick={event => openDevice(event.currentTarget, device, { mode: "existing" })}>Link existing</Button>}
          <Button size="sm" variant={kind === "place" ? "secondary" : "ghost"} className="min-h-11 sm:min-h-9"
            aria-label={`Set up ${name} · ${reference}`} aria-haspopup="dialog"
            onClick={event => openDevice(event.currentTarget, device, { mode: "new" })}>Add unit</Button>
        </div>
      </li>)}
    </ul>
  </div>;
}

/** All suggestions are a projection of this account's registry snapshot. A review
 * only starts a local selection. The server verifies each device again on save. */
export function Adoption({ groups, entities, review, openDevice, canLink, canPlace, areaMatches, assets, accountId,
  scope: { expanded, recent }, setScope }: Actions & {
  groups: readonly BrowserFloor[]; areaMatches: AreaMatches; assets: readonly ImportTarget[]; accountId: string;
  scope: SuggestionScope; setScope: (scope: SuggestionScope) => void;
}) {
  const { batches, check, place } = useMemo(() => adoptionGroups(groups, entities, recent), [groups, entities, recent]);
  const heading = useRef<HTMLHeadingElement>(null);
  const status = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!recent) return;
    // The matching dialog and the dismissed receipt each remove their own opener.
    // A replacement picker or the search field can already own focus.
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) status.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [recent]);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [choice, setChoice] = useState<Tab>("rooms");
  const totals = { rooms: batches.reduce((n, batch) => n + batch.devices.length, 0), check: check.length, place: place.length };
  const available = tabs.filter(([key]) => totals[key] > 0);
  if (!available.length && !recent) return null;
  const tab = totals[choice] > 0 ? choice : available[0]?.[0] ?? "rooms";
  const featured = batches[0];
  const total = totals.rooms + totals.check + totals.place;
  const more = total - (featured?.devices.length ?? 0);
  return <section aria-label="Suggested imports" className="rounded-lg border border-line bg-surface-2 px-3 py-2 sm:px-4">
    <div className="flex flex-wrap items-center justify-between gap-x-3">
      <h3 ref={heading} tabIndex={-1} className="scroll-mt-24 text-sm font-semibold text-ink">Suggested imports</h3>
      {!recent && more > 0 && <button type="button" aria-expanded={expanded} aria-controls="adoption-choices"
        onClick={() => setScope({ expanded: !expanded })}
        className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-accent-text hover:underline sm:min-h-9">
        {expanded ? "Show fewer" : `See all ${total}`}
        <ChevronDown aria-hidden="true" className={expanded ? "size-4 rotate-180" : "size-4"} />
      </button>}
    </div>
    {!expanded && (featured
      ? <Batch batch={featured} entities={entities} review={review} featured />
      : <p className="pb-2 text-sm text-ink-2">{[check.length && `${check.length} to check for duplicates`,
        place.length && `${place.length} without a confirmed room`].filter(Boolean).join(" · ")}</p>)}
    <div id="adoption-choices" hidden={!expanded}>
      {expanded && <>
        {recent ? <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
          <span ref={status} role="status" tabIndex={-1} className="scroll-mt-24 rounded-sm focus-visible:outline-2 focus-visible:outline-ring">
            {recent.size} {recent.size === 1 ? "area matched" : "areas matched"} · {total
            ? `${total} ${total === 1 ? "device" : "devices"} to review` : "No suggestions for these areas"}</span>
          <Button size="sm" className="min-h-11 sm:min-h-9" variant="ghost"
            onClick={() => {
              setChoice("rooms");
              setScope({ expanded: true });
              requestAnimationFrame(() => (heading.current ?? document.getElementById("device-import"))?.focus());
            }}>All suggestions</Button>
        </div> : !picked.size && <AreaMatching options={areaMatches} accountId={accountId} groups={groups} assets={assets}
          onSaved={(_, bound) => { setChoice("rooms"); setScope({ expanded: true, recent: bound }); }} />}
        {available.length > 1 && <div role="group" aria-label="Suggestion type"
          className="flex flex-wrap gap-x-3 border-y border-line">
          {available.map(([key, title]) => <button key={key} type="button" aria-pressed={tab === key}
            onClick={() => setChoice(key)}
            className="inline-flex min-h-11 items-center gap-1 border-b-2 border-transparent text-sm text-ink-2 aria-pressed:border-accent aria-pressed:font-medium aria-pressed:text-accent-text">
            {title} <span className="vh-tnum text-xs">{totals[key]}</span>
          </button>)}
        </div>}
        {tab === "rooms" ? <>
          <AcrossRooms key={recent ? "matched" : "all"} batches={batches} entities={entities} review={review} />
          <div className="max-h-[min(50dvh,26rem)] divide-y divide-line overflow-y-auto">
            {batches.map(batch => <Batch key={batch.devices[0]!.deviceId} batch={batch} entities={entities} review={review} />)}
          </div>
        </> : <Manual key={tab} devices={tab === "check" ? check : place} picked={picked} setPicked={setPicked}
          kind={tab} openDevice={openDevice} entities={entities} canLink={canLink} canPlace={canPlace} review={review} />}
      </>}
    </div>
  </section>;
}
