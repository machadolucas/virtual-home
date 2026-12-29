"use client";

import { IgnoreButton, IgnoredItems } from "@/features/ha/ReviewControls";
import type { ReviewTarget } from "@/server/services/haReview";
import {
  availableForImport, DEVICE_LIST_STEP, deviceViews, filterDevices, shownDeviceGroups, suggestedTarget, type DeviceView,
} from "./deviceFilters";
import { createdEquipmentHubHref } from "../../equipment/new/links";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useTransition, type RefObject } from "react";
import { Cpu, Search, X } from "lucide-react";
import { ASSET_CATEGORIES, HA_LINK_ROLES, type AssetCategory, type HaLinkRole } from "@/db/schema";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  Field,
  IconButton,
  Input,
  RadioGroup,
  Select,
  Switch,
} from "@/ui";
import { CATEGORY_LABEL, HA_LINK_ROLE_HELP, HA_LINK_ROLE_LABEL } from "@/features/assets/labels";
import { isBatteryPercentage } from "@/features/assets/equipmentEntityRole";
import { useAction } from "@/features/settings/actionClient";
import { rankImportTargets, type ImportTarget } from "./importTargets";
import { ImportSelection } from "./ImportSelection";
import { Adoption, type SuggestionScope } from "./Adoption";
import type { AreaMatches } from "./AreaMatching";
import { PairEquipment } from "./PairEquipment";
import { ScopedAdoption } from "./ScopedAdoption";
import { reviewLimit, scopedKind } from "./scopedAdoptionGroups";
import type { AdoptionRoomOption } from "./AdoptionRoom";
import { chooseReading, deviceReference, deviceTitle, duplicateNames, needsReview, suggestedCategory, type PickedDevice } from "./importBatch";
import { importHaDevice } from "@/server/actions/ha/import";

/**
 * What to say about an entity Home Assistant is not providing. `live` and "not measured yet" say
 * nothing at all — a note on every healthy row would be noise, and claiming staleness we have not
 * measured would be worse.
 */
const LIVENESS_NOTE: Record<string, string | null> = {
  live: null,
  unmeasured: null,
  restored: "restored — Home Assistant lists it but no integration provides it",
  unavailable: "unavailable right now",
  unknown: "no value (unknown)",
  no_state: "no state object at all",
};

const NO_LOCATION = "__none";
const NO_ROLE = "__skip";

export interface BrowserDevice {
  canPair?: boolean;
  adoption?: "ready" | "match" | "check" | "place";
  firstSeenMs?: number;
  ignored?: boolean;
  deviceId: string;
  name: string | null;
  nameByUser: string | null;
  manufacturer: string | null;
  model: string | null;
  areaName: string | null;
  entryType: string | null;
  entityCount: number;
  visibleEntityCount: number;
  /** Of the visible entities, how many HA is actually providing right now. */
  liveEntityCount: number;
  /** Visible entities that are restored, unavailable, unknown or stateless. */
  deadEntityCount: number;
  /** No snapshot has measured liveness yet, so nothing is claimed about it. */
  livenessUnmeasured: boolean;
  linkedAssetId: string | null;
  linkedAssetName: string | null;
  owners: { id: string; name: string; wholeDevice: boolean }[];
  reviewKey: string;
  possible?: { id: string; name: string; room: string; roomId?: string };
  matchedReading: string | null;
  matchedReadingRegistryId: string | null;
  suggestedLocationId: string | null;
  suggestedLocationName: string | null;
  suggestedLocationSource: "confirmed" | "suggested" | null;
}

export interface BrowserFloor {
  floorId: string | null;
  floorName: string;
  areas: { areaId: string | null; areaName: string; devices: BrowserDevice[] }[];
}

export interface BrowserEntity {
  batteryConflict?: boolean;
  ignored?: boolean;
  registryId: string;
  entityId: string;
  domain: string;
  name: string | null;
  deviceClass: string | null;
  unitOfMeasurement: string | null;
  entityCategory: string | null;
  state: string | null;
  liveness: "live" | "restored" | "unavailable" | "unknown" | "no_state" | null;
  disabledBy?: string;
  hiddenBy?: string;
  linkedAssetName?: string;
  linkedAssetIds?: string[];
}

export interface Choice {
  value: string;
  label: string;
  hint?: string;
}


/**
 * Browse the cached Home Assistant registry and turn a device into equipment.
 *
 * The web process uses the worker's cached registry, so browsing still works between syncs.
 *
 * Diagnostic entities are included because useful readings such as battery level commonly use that
 * category. Disabled or hidden entities remain out by default; the toggle says how many devices
 * that hides.
 */
export function RegistryBrowser({
  accountId,
  destination,
  groups,
  ignoredItems,
  showIgnored,
  hiddenDeviceCount,
  deadDeviceCount,
  livenessUnmeasured,
  cacheEmpty,
  includeHidden,
  showDead,
  query,
  locations,
  rooms,
  areaMatches,
  assets,
  entitiesByDevice,
}: {
  accountId: string;
  destination?: Choice;
  groups: readonly BrowserFloor[];
  ignoredItems: (ReviewTarget & { name: string })[];
  showIgnored: boolean;
  hiddenDeviceCount: number;
  deadDeviceCount: number;
  /** No state snapshot has measured liveness yet, so nothing may be claimed about it. */
  livenessUnmeasured: boolean;
  cacheEmpty: boolean;
  includeHidden: boolean;
  showDead: boolean;
  query: string;
  locations: readonly Choice[];
  rooms: readonly AdoptionRoomOption[];
  areaMatches: AreaMatches;
  assets: readonly ImportTarget[];
  /** Entities per device, pre-loaded for the devices on this page. */
  entitiesByDevice: Record<string, BrowserEntity[]>;
}) {
  const router = useRouter();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [selected, setSelected] = useState<Map<string, PickedDevice>>(() => new Map());
  const [scopedReview, setScopedReview] = useState<{ destination?: PickedDevice["placement"] }>();
  if (scopedReview && !selected.size) setScopedReview(undefined);
  const firstKind = selected.values().next().value?.guided;
  const restricted = scopedReview || firstKind === "place" ? firstKind : undefined;
  const reviewRooms = useMemo(() => destination ? rooms.filter(room => room.value === destination.value) : rooms,
    [destination, rooms]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [view, setView] = useState<DeviceView>(destination ? "available" : "all");
  const [area, setArea] = useState<Choice>();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const extraFilters = Number(includeHidden) + Number(showDead) + Number(showIgnored);
  const [draftQuery, setDraftQuery] = useState(query);
  const [navigating, navigate] = useTransition();
  const filtering = navigating || query !== draftQuery;
  // Keep the only single-device editor above the filtered rows. A delayed or lost
  // reply must remain checkable even if search or a fresh link removes its row.
  const [visit, setVisit] = useState<ImportVisit>();
  const trigger = useRef<HTMLButtonElement>(null);
  const retryTrigger = useRef<HTMLButtonElement>(null);
  const transition = useTransition();
  const openDevice = useCallback<OpenDevice>((button, device, start) => {
    trigger.current = button;
    setVisit(previous => ({ key: (previous?.key ?? 0) + 1, open: true, device, start }));
  }, []);
  const locked = bulkBusy || unconfirmed || !!visit?.resume;
  const startReview = useRef<(() => void) | null>(null);
  const [receipt, setReceipt] = useState(false);
  function review(picks: Map<string, PickedDevice>, scoped: boolean) {
    if (!picks.size || !startReview.current || selected.size || locked || filtering || receipt) return;
    // Keep the original room through list filters, edits and retries. One-time placement
    // already freezes its own choice on each row.
    const mapped = scoped && destination && picks.values().next().value?.guided !== "place";
    const room = mapped ? reviewRooms[0] : undefined;
    if (mapped && !room) return;
    setScopedReview(scoped ? { destination: room && { value: room.value, reviewKey: room.reviewKey } } : undefined);
    setSelected(picks);
    startReview.current();
  }
  // The guide unmounts while reviewing and showing receipts. Keep the saved area
  // and room identities through that round trip, scoped to this account and list.
  const [suggestions, setSuggestions] = useState<SuggestionScope>({ expanded: false });
  const globalView = !destination && !query && !area && view === "all" && !extraFilters;
  if (suggestions.expanded && !globalView && !selected.size && !locked && !receipt) {
    setSuggestions({ expanded: false });
  }
  /**
   * The filter values as of *now*, read at the moment the debounced push fires.
   *
   * `push` used to close over the props, so a search typed and then a toggle flipped within the
   * debounce window pushed the toggle's previous value straight back.
   */
  const latest = useRef({ query, includeHidden, showDead, showIgnored });
  useEffect(() => {
    latest.current = { query, includeHidden, showDead, showIgnored };
  }, [query, includeHidden, showDead, showIgnored]);

  /** The `q` this component last put in the URL, so its own push does not look like navigation. */
  const pushedQuery = useRef(query);

  // Follow the URL when it changes for a reason that is not this box — back/forward, or a link
  // into a filtered view. The input is controlled rather than remounted with `key={query}`:
  // remounting on our own debounced push stole the caret 250 ms after every pause in typing.
  useEffect(() => {
    if (query !== pushedQuery.current) {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      pushedQuery.current = query;
      setDraftQuery(query);
    }
  }, [query]);

  // A pending push after this component is gone yanks the user back to a page they have left.
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  const targetIds = useMemo(() => new Set(assets.map(unit => unit.value)), [assets]);
  // Keep choosing must not turn a guided review into a regular bulk import.
  const canAdd = useCallback((device: BrowserDevice, size: number) => !restricted ||
    (size < reviewLimit(restricted) && scopedKind(device, targetIds, destination?.value) === restricted),
  [restricted, targetIds, destination]);
  const select = useCallback((devices: BrowserDevice[], checked: boolean) => {
    setSelected(previous => {
      const next = new Map(previous);
      const first = previous.values().next().value;
      for (const device of devices) {
        if (!checked) next.delete(device.deviceId);
        else if (!canAdd(device, next.size)) continue;
        else if (!next.has(device.deviceId)) next.set(device.deviceId, {
          ...(restricted && { guided: restricted }),
          ...(restricted === "place" && { placement: first?.placement }),
          device, reference: deviceReference(device, entitiesByDevice[device.deviceId] ?? []), category: suggestedCategory(device, entitiesByDevice[device.deviceId] ?? []), readings: [],
        });
      }
      return next;
    });
  }, [entitiesByDevice, canAdd, restricted]);

  const references = useMemo(() => new Map(assets.flatMap(unit =>
    unit.reference ? [[unit.value, unit.reference] as const] : [])), [assets]);
  // A selected device can gain a link and disappear from Available while the list is open.
  const registry = useMemo(() => new Map(groups.flatMap(floor =>
    floor.areas.flatMap(section => section.devices.map(device => [device.deviceId, device] as const)))), [groups]);
  const { counts, options: areaOptions, results: visibleGroups } = useMemo(
    () => filterDevices(groups, targetIds, view, area, destination?.value),
    [groups, targetIds, view, area, destination],
  );
  const visible = useMemo(() => new Map(visibleGroups.flatMap(floor =>
    floor.areas.flatMap(area => area.devices.map(device => [device.deviceId, device] as const)))), [visibleGroups]);
  const visibleDeviceCount = visible.size;
  const needsReference = useMemo(() => duplicateNames(visible.values()), [visible]);
  // Reset the display limit on a different search, but keep the same keyed rows
  // mounted across a refresh or when a matching reading changes.
  const scope = JSON.stringify([query, includeHidden, showDead, showIgnored, view, area?.value]);
  const [expanded, setExpanded] = useState<{ scope: string; limit: number }>();
  if (expanded && expanded.scope !== scope) setExpanded(undefined);
  const shown = Math.min(visibleDeviceCount, expanded?.scope === scope ? expanded.limit : DEVICE_LIST_STEP);
  const remaining = visibleDeviceCount - shown;
  const shownGroups = useMemo(() => shownDeviceGroups(visibleGroups, shown), [visibleGroups, shown]);
  const results = useRef<HTMLFieldSetElement>(null);
  const nextRow = useRef<number | null>(null);
  function showMore(limit: number) {
    nextRow.current = shown;
    setExpanded({ scope, limit });
  }
  useEffect(() => {
    const index = nextRow.current;
    if (index === null) return;
    nextRow.current = null;
    if (filtering || !expanded) return;
    // Keep keyboard and touch users at the first new device as the button moves down.
    const row = results.current?.querySelectorAll<HTMLLIElement>("[data-device-row]")[index];
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "start" });
  }, [expanded, filtering]);
  // During a debounced search the rows can still belong to the previous query.
  const matchingAreas = !destination && query.trim() && !filtering
    ? visibleGroups.flatMap(floor => floor.areas.filter(area => area.available.length > 0))
    : [];

  const push = useCallback(
    (next: { q?: string; hidden?: boolean; dead?: boolean; ignored?: boolean }) => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      const current = latest.current;
      const params = new URLSearchParams(window.location.search);
      for (const key of ["q", "hidden", "dead", "ignored"]) params.delete(key);
      const q = next.q === undefined ? current.query : next.q;
      const hidden = next.hidden === undefined ? current.includeHidden : next.hidden;
      const dead = next.dead === undefined ? current.showDead : next.dead;
      const ignored = next.ignored ?? current.showIgnored;
      if (ignored) params.set("ignored", "1");
      if (q !== "") params.set("q", q);
      if (hidden) params.set("hidden", "1");
      if (dead) params.set("dead", "1");
      pushedQuery.current = q;
      latest.current = { query: q, includeHidden: hidden, showDead: dead, showIgnored: ignored };
      const search = params.toString();
      navigate(() => router.replace(
        search === "" ? "/home-assistant" : `/home-assistant?${search}`,
        { scroll: false },
      ));
    },
    [router, navigate],
  );

  const onType = useCallback(
    (value: string) => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      if (value === latest.current.query && value === pushedQuery.current) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        if (window.location.pathname === "/home-assistant") push({ q: value });
        else setDraftQuery(latest.current.query);
      }, 250);
    },
    [push],
  );

  const updateRole = useCallback((device: BrowserDevice, entity: BrowserEntity, role: HaLinkRole | null) => {
    setSelected(previous => {
      const current = previous.get(device.deviceId);
      if (!current || needsReview(current, device)) return previous;
      const next = new Map(previous);
      next.set(device.deviceId, chooseReading(current, entity, role));
      return next;
    });
  }, []);

  // Keep the previous rows inert while typing without reconstructing every device,
  // import dialog and reading selector on each subsequent keystroke.
  const handleBulkBusy = useCallback((busy: boolean) => {
    setBulkBusy(busy);
    if (busy && timer.current !== null) clearTimeout(timer.current);
  }, []);

  const deviceRows = useMemo(() =>
    shownGroups.map((floor) => (
      <div key={floor.floorId ?? "__none"} className="flex flex-col gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-ink-3">
          {floor.floorName}
        </h3>
        {floor.areas.map((area) => (
          <div key={area.areaId ?? "__none"} className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 [overflow-wrap:anywhere]">
                <h4 className="text-sm font-medium text-ink-2">{area.areaName}</h4>
                {area.devices.length < area.total && <span className="text-xs text-ink-2">
                  {area.devices.length} of {area.total} shown
                  {!destination && !restricted && area.available.length > 1 && " · Area selection includes all available matches"}
                </span>}
              </div>
              {!destination && !restricted && <SelectAvailable name={area.areaName} devices={area.available} disabled={locked}
                selected={selected} select={select} />}
            </div>
            <ul className="flex list-none flex-col divide-y divide-line rounded-md border border-line">
              {area.devices.map((device) => (
                <DeviceRow key={device.deviceId} device={device} accountId={accountId}
                  destination={destination} targetIds={targetIds} references={references}
                  cannotPick={!selected.has(device.deviceId) && !canAdd(device, selected.size)}
                  entities={entitiesByDevice[device.deviceId] ?? EMPTY_ENTITIES}
                  showReference={needsReference(device) && !device.matchedReading}
                  openDevice={openDevice} locked={locked} picked={selected.get(device.deviceId)} select={select} updateRole={updateRole} />
              ))}
            </ul>
          </div>
        ))}
      </div>
    )),
    [shownGroups, accountId, destination, selected, locked, select, openDevice, updateRole, needsReference, entitiesByDevice, targetIds, references, restricted, canAdd],
  );

  if (cacheEmpty && !selected.size && !visit && !receipt) {
    return (
      <p className="max-w-prose text-sm leading-6 text-ink-2">
        The registry cache is empty. The worker owns the connection to Home Assistant and fills this
        in on start, on every reconnect and hourly as a safety net — so an empty cache means the
        worker has not run, not that your instance has no devices.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {globalView && !filtering && !selected.size && !locked && !receipt && (
        <Adoption groups={groups} entities={entitiesByDevice} openDevice={openDevice}
          scope={suggestions} setScope={setSuggestions}
          areaMatches={areaMatches} assets={assets} accountId={accountId}
          canPlace={rooms.length > 0}
          canLink={targetIds.size > 0}
          review={picks => review(picks, false)} />
      )}
      {!destination && !query && !filtering && !area && view === "all" && !includeHidden && !showIgnored &&
        !selected.size && !locked && !receipt &&
        <PairEquipment accountId={accountId} assets={assets} current={registry} entities={entitiesByDevice} />}
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(10rem,16rem)_auto]">
        <label className="col-span-2 min-w-0 sm:col-span-1">
          <span className="sr-only">Search devices</span>
          <Input
            type="search"
            className="[&::-webkit-search-cancel-button]:hidden"
            disabled={bulkBusy}
            value={draftQuery}
            onChange={(event) => {
              setDraftQuery(event.target.value);
              onType(event.target.value);
            }}
            placeholder="Device, equipment, room or reading…"
            icon={<Search aria-hidden="true" />}
            trailing={
              draftQuery === "" ? undefined : (
                <IconButton
                  label="Clear search"
                  variant="ghost"
                  size="sm"
                  disabled={bulkBusy}
                  icon={<X aria-hidden="true" />}
                  onClick={() => {
                    setDraftQuery("");
                    push({ q: "" });
                  }}
                />
              )
            }
          />
        </label>
        <Select ariaLabel="Home Assistant area" options={areaOptions} value={area?.value ?? "all"}
          onValueChange={value => setArea(value === "all" ? undefined : areaOptions.find(item => item.value === value))}
          disabled={bulkBusy} />
        <button type="button" aria-expanded={filtersOpen} aria-controls="registry-visibility"
          className="min-h-11 rounded-md px-2 text-sm font-medium hover:bg-surface-2 aria-expanded:bg-accent-soft aria-expanded:text-accent-text sm:min-h-9"
          onClick={() => setFiltersOpen(!filtersOpen)}>
          Device filters{extraFilters > 0 && <span className="ml-1 text-accent-text">({extraFilters})</span>}
        </button>
      </div>
      <div id="registry-visibility" hidden={!filtersOpen} className="space-y-3 rounded-lg border border-line p-3">
        <Switch
          checked={includeHidden}
          disabled={bulkBusy || navigating}
          onCheckedChange={checked => push({ q: draftQuery, hidden: checked })}
          label="Show disabled and hidden things"
          hint={includeHidden ? "Including disabled devices and hidden readings."
            : `${hiddenDeviceCount} hidden or disabled devices excluded.`}
        />
        <Switch
          checked={showDead}
          disabled={bulkBusy || navigating}
          onCheckedChange={checked => push({ q: draftQuery, dead: checked })}
          label="Show things Home Assistant is not providing"
          hint={livenessUnmeasured ? "Waiting for the first readings. No devices are hidden for missing readings yet."
            : showDead ? "Including offline devices and readings that Home Assistant no longer provides."
              : `${deadDeviceCount} devices with no live readings excluded.`}
        />
        {!destination && <IgnoredItems items={ignoredItems} showIgnored={showIgnored} accountId={accountId}
          disabled={bulkBusy || navigating || !!visit?.resume}
          onChange={ignored => push({ q: draftQuery, ignored })} />}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <div role="group" aria-label="Device status"
          className="grid w-full grid-cols-4 rounded-lg bg-surface-2 p-1 sm:flex sm:w-auto">
          {deviceViews.map(([key, title]) => (
            <button type="button" key={key} aria-label={`${title} ${counts[key]}`} aria-pressed={key === view} disabled={bulkBusy}
              onClick={() => setView(key)}
              className="flex min-h-11 flex-col items-center justify-center gap-0.5 rounded-md px-0.5 text-xs font-medium text-ink-2 hover:bg-surface-3 aria-pressed:bg-paper aria-pressed:text-accent-text aria-pressed:shadow-sm sm:min-h-8 sm:flex-row sm:gap-2 sm:px-3 sm:text-sm">
              <span>{key === "possible" ? <><span className="max-sm:sr-only">Possible </span><span className="max-sm:capitalize">matches</span></> : title}</span>
              <span className="vh-tnum text-xs">{counts[key]}</span>
            </button>
          ))}
        </div>
        <span role="status" className={`text-xs text-ink-2 ${remaining ? "" : "max-sm:sr-only"}`}>
          {filtering ? "Updating…" : remaining ? `Showing ${shown} of ${visibleDeviceCount} devices` : `${visibleDeviceCount} shown`}
        </span>
      </div>
      {view === "possible" && visibleDeviceCount > 0 && <p className="text-sm text-ink-2">
        Same make and model in a confirmed room. Review each match before linking.
      </p>}
      {!globalView && view !== "linked" && !extraFilters && !filtering && !selected.size && !locked && !receipt &&
        <ScopedAdoption devices={visible} targetIds={targetIds} destination={destination} rooms={reviewRooms}
          entities={entitiesByDevice} review={picks => review(picks, true)} />}
      {view === "linked" && visibleDeviceCount > 0 && !destination && !selected.size && !locked && !filtering && (
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-ink-2">
          Plan maintenance for several units together.
          <Link href="/equipment/systems" prefetch={false}
            className="inline-flex min-h-11 items-center font-medium text-accent-text underline underline-offset-4 sm:min-h-8">
            Group equipment in Systems
          </Link>
        </p>
      )}

      {visit?.resume && <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-accent-soft p-3 text-sm">
        <p className="min-w-0 wrap-anywhere">No confirmation came back for {deviceTitle(visit.device)}.</p>
        <Button ref={retryTrigger} onClick={() => setVisit({ ...visit, open: true })}>Check import</Button>
      </div>}
      {visit && <ImportEditor key={visit.key} start={visit.start} transition={transition}
        trigger={visit.resume ? retryTrigger : trigger} open={visit.open}
        current={{ accountId, destination, device: visible.get(visit.device.deviceId) ?? visit.device,
          entities: entitiesByDevice[visit.device.deviceId] ?? EMPTY_ENTITIES, locations, assets }}
        inResults={visible.has(visit.device.deviceId)}
        onClose={resume => setVisit({ ...visit, open: false, resume })} />}
      {!restricted && matchingAreas.length > 1 && <SelectAvailable devices={matchingAreas.flatMap(area => area.available)}
        disabled={locked || filtering} selected={selected} select={select} />}
      {visibleDeviceCount === 0 ? (
        <div className="flex flex-wrap items-center gap-x-4 text-sm text-ink-2">
          <p>{filtering ? "Updating devices…" : view === "possible" ? "No possible matches in this view."
            : view === "linked" ? "No linked devices in this view."
              : view === "available" ? "No available devices in this view." : "No devices match this search."}</p>
          {!filtering && (area || view !== "all" || query) &&
            <Button size="sm" disabled={bulkBusy} onClick={() => {
              setView("all");
              setArea(undefined);
              if (query) {
                setDraftQuery("");
                push({ q: "" });
              }
            }}>Show all devices</Button>}
        </div>
      ) : (
        <FilteringContext.Provider value={filtering}>
          <fieldset ref={results} aria-label="Device results" disabled={filtering} aria-busy={filtering} className="flex min-w-0 flex-col gap-4">
            {deviceRows}
            {remaining > 0 && <div className="flex flex-wrap items-center justify-center gap-2 text-sm text-ink-2">
              <span className="vh-tnum">{remaining} {remaining === 1 ? "device" : "devices"} remaining</span>
              <Button type="button" className="min-h-11 scroll-mb-24" disabled={bulkBusy}
                onClick={() => showMore(shown + DEVICE_LIST_STEP)}>
                Show {Math.min(remaining, DEVICE_LIST_STEP)} more
              </Button>
              {remaining > DEVICE_LIST_STEP && <Button type="button" variant="ghost" className="min-h-11 scroll-mb-24"
                disabled={bulkBusy} onClick={() => showMore(visibleDeviceCount)}>
                Show all {visibleDeviceCount}
              </Button>}
            </div>}
          </fieldset>
        </FilteringContext.Provider>
      )}
      <ImportSelection accountId={accountId} selected={selected} current={visible} registry={registry}
        startReview={startReview} onReceipt={setReceipt} rooms={reviewRooms} destination={destination}
        scopedTargets={scopedReview ? targetIds : undefined} reviewedDestination={scopedReview?.destination}
        entities={entitiesByDevice} onChange={setSelected} busy={bulkBusy} filtering={filtering || !!visit?.resume} onUnconfirmed={setUnconfirmed}
        onBusy={handleBulkBusy} />
    </div>
  );
}

const EMPTY_ENTITIES: readonly BrowserEntity[] = [];

// Disable the stale results together when typing without rerendering every device.
// Only links and portalled options need an explicit lock outside normal fieldset rules.
const FilteringContext = createContext(false);

function OwnerLink({ id, label, locked }: { id: string; label: string; locked: boolean }) {
  const filtering = useContext(FilteringContext);
  return locked || filtering
    ? <span className="inline-flex min-h-11 items-center text-xs text-ink-3 sm:min-h-8">Already {label}</span>
    : <Link href={`/equipment/${id}?tab=connections`} scroll={false} prefetch={false}
        className="inline-flex min-h-11 min-w-0 items-center rounded-sm text-xs font-medium text-accent-text underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring sm:min-h-8">
        Already {label}
      </Link>;
}

// Selecting a reading changes only that device's entry. New registry data and
// filter locks still propagate to every affected row.
const DeviceRow = memo(function DeviceRow({
  device, accountId, destination, targetIds, references, entities, showReference, locked, picked, select, openDevice, updateRole, cannotPick,
}: Omit<ImportDialogProps, "locations" | "assets"> & {
  cannotPick: boolean;
  targetIds: ReadonlySet<string>;
  references: ReadonlyMap<string, string>;
  openDevice: OpenDevice;
  showReference: boolean;
  locked: boolean;
  picked?: PickedDevice;
  select: (devices: BrowserDevice[], checked: boolean) => void;
  updateRole: (device: BrowserDevice, entity: BrowserEntity, role: HaLinkRole | null) => void;
}) {
  const possible = suggestedTarget(device, destination?.value, targetIds);
  const referenceId = showReference || device.matchedReading ? `reference-${device.deviceId}` : undefined;
  return (
    <li data-device-row="" tabIndex={-1}
      className="grid scroll-my-24 grid-cols-[1.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-3 py-2.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:grid-cols-[2.75rem_minmax(0,1fr)_auto]"
    >
      <span className="relative flex min-h-11 w-6 shrink-0 items-center gap-3 sm:w-11">
        {!destination && availableForImport(device) ? (
          <>
          {/* The name is the label, but repeating it inline would double every
              row; an external sr-only label keeps the accessible name. */}
          <label
            htmlFor={`select-${device.deviceId}`}
            className="sr-only"
          >
            Select {deviceTitle(device)} for bulk
            import
          </label>
          <Checkbox
            id={`select-${device.deviceId}`}
            className="after:absolute after:inset-y-0 after:-left-3 after:w-11 after:content-['']"
            describedBy={referenceId}
            checked={!!picked}
            disabled={locked || cannotPick}
            onCheckedChange={(checked) =>
              select([device], checked === true)
            }
          />
          </>
        ) : (
          null
        )}
        <Cpu aria-hidden="true" className="hidden size-4 shrink-0 text-ink-3 sm:block" />
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 [overflow-wrap:anywhere]">
        <span className="min-w-0 text-sm font-medium text-ink">
          {deviceTitle(device)}
        </span>
        {device.entryType === "service" ? (
          <Badge tone="neutral" size="sm">
            Software
          </Badge>
        ) : null}
        <span className="min-w-0 text-xs text-ink-3">
          {[device.manufacturer, device.model].filter(Boolean).join(" ") ||
            "no manufacturer recorded"}
        </span>
        <span className="vh-tnum text-xs text-ink-3">
          {device.visibleEntityCount} of {device.entityCount} entities
        </span>
        {device.livenessUnmeasured ? null : device.liveEntityCount === 0 &&
          device.deadEntityCount > 0 ? (
          <Badge tone="overdue" size="sm">
            Nothing live
          </Badge>
        ) : device.deadEntityCount > 0 ? (
          <Badge tone="stale" size="sm">
            {device.deadEntityCount} not live
          </Badge>
        ) : null}
        {device.owners.map(owner => <OwnerLink key={owner.id} id={owner.id} locked={locked}
          label={[owner.name, references.get(owner.id)].filter(Boolean).join(" · ")} />)}
        {showReference && <span id={referenceId}
          className="basis-full font-mono text-xs text-ink-2">
          {deviceReference(device, entities)}
        </span>}
        {possible && <span className="basis-full text-xs font-medium text-accent-text [overflow-wrap:anywhere]">
          Possible match · {possible.name} · {possible.room}{references.has(possible.id) && " · " + references.get(possible.id)}
        </span>}
        {device.matchedReading && <span id={referenceId} className="basis-full text-xs text-ink-2 [overflow-wrap:anywhere]">
          {readingExplanation(device)}
        </span>}
      </span>
      <span className="col-span-2 flex min-w-0 flex-wrap items-center justify-end gap-1 sm:col-span-1 max-md:[&>button]:min-h-11 max-sm:[&>button]:px-1.5">
        {(!destination || device.ignored) && <IgnoreButton disabled={locked || !!picked} accountId={accountId} ignored={device.ignored} targets={[{ kind: "device", registryId: device.deviceId }]}/>}
        <ImportActions device={device} referenceId={referenceId} possible={possible}
          hasTargets={targetIds.size > 0} disabled={locked || !!picked} openDevice={openDevice} />
      </span>
      {picked && (
        <div className="col-span-2 min-w-0 sm:col-start-2">
          <BulkEntityChoices
            deviceName={device.nameByUser ?? device.name ?? device.deviceId}
            matchId={device.matchedReadingRegistryId}
            entities={entities}
            selected={picked}
            disabled={locked || needsReview(picked, device)}
            onRoleChange={(entity, role) => updateRole(device, entity, role)}
          />
        </div>
      )}
    </li>
  );
});

function SelectAvailable({ name, devices, selected, disabled, select }: {
  name?: string; devices: BrowserDevice[]; selected: Map<string, PickedDevice>; disabled: boolean;
  select: (devices: BrowserDevice[], checked: boolean) => void;
}) {
  if (devices.length < 2) return null;
  const acrossAreas = name === undefined;
  const all = devices.every(device => selected.has(device.deviceId));
  const label = `${all ? "Deselect" : "Select"} ${devices.length} available`;
  return <Button variant={acrossAreas ? "secondary" : "ghost"} size="sm" disabled={disabled}
    className={acrossAreas ? "min-h-11 self-start md:min-h-9" : "max-md:min-h-11"}
    aria-label={acrossAreas ? undefined : `${label} devices in ${name}`}
    onClick={() => select(devices, !all)}>
    {acrossAreas ? `${label} matches` : label}
  </Button>;
}

function readingExplanation(device: BrowserDevice) {
  return `${device.matchedReadingRegistryId ? "Matched reading" : "One of several matches"} · ${device.matchedReading}`;
}

/** Reorder the display only. Defaults and review payloads keep the original registry order. */
function readingOrder(entities: readonly BrowserEntity[], matchId: string | null) {
  if (!matchId) return entities;
  const index = entities.findIndex(entity => entity.registryId === matchId);
  if (index <= 0) return entities;
  return [entities[index]!, ...entities.slice(0, index), ...entities.slice(index + 1)];
}

function EntityStatusBadges({ entity, matched, previous }: {
  entity: BrowserEntity;
  matched: boolean;
  previous?: boolean;
}) {
  const state = entity.liveness;
  const label = state === "unavailable" ? "Unavailable" : state === "unknown" ? "Unknown" : state === "restored" ? "Restored" : state === "no_state" ? "No state" : null;
  return <span className="flex flex-wrap gap-1">
    {matched && <Badge tone="accent" size="sm">{previous ? "Matched on open" : "Search match"}</Badge>}
    {entity.disabledBy ? <Badge tone="neutral" size="sm">Disabled</Badge> : null}
    {entity.hiddenBy ? <Badge tone="neutral" size="sm">Hidden</Badge> : null}
    {label ? <Badge tone="stale" size="sm">{label}</Badge> : null}
  </span>;
}

function BulkEntityChoices({ deviceName, matchId, entities, selected, disabled, onRoleChange }: {
  deviceName: string;
  matchId: string | null;
  entities: readonly BrowserEntity[];
  selected: PickedDevice;
  disabled: boolean;
  onRoleChange: (entity: BrowserEntity, role: HaLinkRole | null) => void;
}) {
  // Keep the search hint stable while roles are being edited, even if the device
  // is still visible under a different search. Reopening uses the current search.
  const [expanded, setExpanded] = useState<{ matchId: string | null } | null>(null);
  const filtering = useContext(FilteringContext);
  const roles = new Map(selected.readings.map(reading => [reading.registryId, reading.role]));
  return (
    <details className="rounded-sm bg-surface-2 px-2.5 text-sm"
      onToggle={event => setExpanded(event.currentTarget.open ? { matchId } : null)}>
      <summary className="cursor-pointer py-3 text-accent-text max-md:min-h-11 md:py-2">
        {roles.size ? `${roles.size} selected · Edit connections` : "Choose readings or controls"}
      </summary>
      {expanded && <div className="pb-2">
      <p className="mb-2 text-xs leading-5 text-ink-2">
        {deviceName} is already selected. Add any readings you need. Only one can be primary and one can monitor battery level.
      </p>
      {entities.length === 0 ? (
        <p className="text-xs text-ink-3">No visible entities are available for this device.</p>
      ) : (
        <ul aria-label={`Readings and controls for ${deviceName}`}
          className="grid list-none grid-cols-[repeat(auto-fit,minmax(min(100%,26rem),1fr))] gap-3">
          {readingOrder(entities, expanded.matchId).map((entity) => (
            <li key={entity.registryId} className="grid min-w-0 grid-cols-1 items-start gap-2 sm:grid-cols-[minmax(0,1fr)_11rem]">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-ink" title={entity.name ?? entity.deviceClass ?? entity.domain}>{entity.name ?? entity.deviceClass ?? entity.domain}</span>
                <span className={`block font-mono text-xs text-ink-3 ${entity.registryId === expanded.matchId ? "break-all" : "truncate"}`}
                  title={entity.entityId}>{entity.entityId}</span>
                <EntityStatusBadges entity={entity} matched={entity.registryId === expanded.matchId} previous={matchId !== expanded.matchId} />
              </span>
              <span className="min-w-0 w-full">
                <Select
                  ariaLabel={`Role for ${entity.entityId}`}
                  selectSize="sm"
                  disabled={disabled || filtering || entity.ignored}
                  value={roles.get(entity.registryId) ?? NO_ROLE}
                  onValueChange={role => {
                    if (!disabled && !filtering && !entity.ignored) onRoleChange(entity, role === NO_ROLE ? null : role as HaLinkRole);
                  }}
                  options={[
                    { value: NO_ROLE, label: "Do not link" },
                    ...HA_LINK_ROLES.filter(role => role !== "battery_level" || isBatteryPercentage(entity)).map((role) => ({
                      value: role,
                      label: HA_LINK_ROLE_LABEL[role],
                      hint: HA_LINK_ROLE_HELP[role],
                    })),
                  ]}
                />
              </span>
            </li>
          ))}
        </ul>
      )}
      </div>}
    </details>
  );
}

type ImportDialogProps = {
  accountId: string;
  destination?: Choice;
  device: BrowserDevice;
  entities: readonly BrowserEntity[];
  locations: readonly Choice[];
  assets: readonly ImportTarget[];
};

type ImportStart = { mode: "new" | "existing"; targetId?: string };
export type OpenDevice = (button: HTMLButtonElement, device: BrowserDevice, start: ImportStart) => void;
type ImportVisit = { key: number; device: BrowserDevice; start: ImportStart; open: boolean; resume?: BrowserDevice };

function ImportActions({ device, referenceId, possible, hasTargets, disabled, openDevice }: {
  device: BrowserDevice;
  referenceId?: string;
  possible?: BrowserDevice["possible"];
  hasTargets: boolean;
  disabled: boolean;
  openDevice: OpenDevice;
}) {
  if (device.ignored) return null;
  const name = deviceTitle(device);
  function action(start: ImportStart, label: string, accessibleName: string) {
    return <Button size="sm" disabled={disabled} aria-haspopup="dialog"
      aria-label={accessibleName} aria-describedby={referenceId}
      onClick={event => openDevice(event.currentTarget, device, start)}>{label}</Button>;
  }
  if (device.linkedAssetId !== null) {
    return action({ mode: "existing", targetId: device.owners.length === 1 ? device.owners[0]?.id : undefined },
      "Link more", `Link more to ${name}`);
  }
  return <>
    {action({ mode: "new" }, "New equipment", `New equipment from ${name}`)}
    {possible
      ? action({ mode: "existing", targetId: possible.id }, "Review link", `Review link to ${possible.name} for ${name}`)
      : hasTargets && action({ mode: "existing" }, "Link existing", `Link existing equipment to ${name}`)}
  </>;
}

function ImportEditor({ current: props, start, trigger, open, onClose, transition, inResults }: {
  inResults: boolean;
  current: ImportDialogProps;
  start: ImportStart;
  trigger: RefObject<HTMLButtonElement | null>;
  open: boolean;
  onClose: (resume?: BrowserDevice) => void;
  transition: ReturnType<typeof useTransition>;
}) {
  const router = useRouter();
  // Keep the choices and review keys together until cancel or save. A background refresh must
  // never silently approve a new sharing arrangement while the old selections are still shown.
  const [review, setReview] = useState<ImportDialogProps | null>(props);
  const [rechecking, setRechecking] = useState(false);
  const [rechecked, setRechecked] = useState(false);
  const [preferenceBusy, setPreferenceBusy] = useState(false);
  const [preferenceChanged, setPreferenceChanged] = useState(false);
  const { accountId, destination, device, entities, locations, assets } = review ?? props;
  const [refreshing, refresh] = transition;
  const isService = device.entryType === "service";
  const freshDevice = !device.owners.length;
  const [mode, setMode] = useState(start.mode);
  const unitPickerId = useId();
  const [existingAssetId, setExistingAssetId] = useState(start.targetId ?? "");
  const [name, setName] = useState(device.nameByUser ?? device.name ?? "");
  const [category, setCategory] = useState<AssetCategory>(() => suggestedCategory(device, entities));
  const differentRoom = destination && device.suggestedLocationSource === "confirmed" &&
    destination.value !== device.suggestedLocationId;
  const [locationId, setLocationId] = useState(isService ? NO_LOCATION :
    differentRoom ? "" : (destination?.value ?? device.suggestedLocationId ?? NO_LOCATION));
  const [linkDevice, setLinkDevice] = useState(freshDevice);
  const options = useMemo(() => rankImportTargets(assets, device, destination?.value), [assets, device, destination]);
  const target = mode === "existing" && existingAssetId ? options.find(asset => asset.value === existingAssetId) : undefined;
  const [roles, setRoles] = useState<Record<string, string>>(() => freshDevice && !target?.hasBattery ? defaultRoles(entities) : {});
  const possible = useMemo(
    () => suggestedTarget(device, destination?.value, new Set(assets.map(unit => unit.value))),
    [device, destination, assets],
  );
  const wholeLinked = device.owners.some(owner => owner.id === target?.value && owner.wholeDevice);

  function chooseTarget(nextMode: "new" | "existing", id: string) {
    const unit = nextMode === "existing" ? assets.find(asset => asset.value === id) : undefined;
    setMode(nextMode);
    setExistingAssetId(id);
    // “Link more” is always additive. Especially for a unit with a single reading, full device
    // control requires a deliberate choice. Fresh imports still work with one confirmation.
    const fresh = nextMode === "new" || !device.owners.length;
    setLinkDevice(fresh);
    setRoles(fresh && !unit?.hasBattery ? defaultRoles(entities) : {});
  }

  const chosen = Object.entries(roles).flatMap(([registryId, role]) =>
    role === NO_ROLE ? [] : [{ registryId, role: role as HaLinkRole }]);
  const call = useAction(importHaDevice, {
    showErrorToast: false,
    keepUnconfirmedOn: ["ha_link_account_changed", "unauthorized"],
    messages: {
      ha_import_changed: "The device, room or equipment links changed. Refresh the choices before saving.",
      ha_import_in_use: "This device’s equipment links changed. Refresh the choices before saving.",
      ha_import_empty: "Choose a new reading or device connection to add.",
      ha_import_unifi: "UniFi devices are excluded from new equipment imports.",
      ha_link_account_changed: "Sign back into the account that started this import.",
      entity_device_mismatch: "A reading moved to another device. Review your selection before linking.",
      ha_target_inactive: "This equipment is no longer in use. Choose another unit.",
      item_ignored: "Restore ignored items in Home Assistant devices before importing them.",
    },
    successTitle: "Linked",
    successDescription: (data) =>
      data.created
        ? `Created equipment with ${data.linkCount} Home Assistant link(s).`
        : `Added ${data.linkCount} ${data.linkCount === 1 ? "connection" : "connections"} to the existing unit.`,
    onSuccess: (data) => {
      onClose();
      setReview(null);
      if (destination && data.created) {
        router.replace(createdEquipmentHubHref(data.assetId, locationId === NO_LOCATION ? undefined : locationId));
      } else if (!data.created) {
        router.push(`/equipment/${data.assetId}?tab=connections`);
      } else {
        router.push(`/equipment/${data.assetId}`);
      }
    },
  });

  // A refresh may reveal a different device owner. Retain the person's own words,
  // but do not transfer a grant of access across that change.
  if (rechecking && !refreshing) {
    setRechecking(false);
    setRechecked(true);
    setPreferenceChanged(false);
    setReview(props);
    setRoles({});
    setLinkDevice(false);
    const updatedMatch = suggestedTarget(props.device, props.destination?.value, new Set(props.assets.map(unit => unit.value)));
    if (!props.assets.some(asset => asset.value === existingAssetId) ||
        (existingAssetId === possible?.id && existingAssetId !== updatedMatch?.id)) setExistingAssetId("");
    if (name === (device.nameByUser ?? device.name ?? "")) setName(props.device.nameByUser ?? props.device.name ?? "");
    if (props.device.entryType === "service") setLocationId(NO_LOCATION);
    else if (isService || (locationId !== NO_LOCATION && !props.locations.some(location => location.value === locationId))) setLocationId("");
  }

  function close() {
    if (call.pending || refreshing || preferenceBusy) return;
    setRechecked(false);
    if (!call.unconfirmed) setReview(null);
    onClose(call.unconfirmed ? device : undefined);
  }

  return (
    <Dialog
      returnFocusRef={trigger}
      open={open}
      onOpenChange={next => { if (!next) close(); }}
      onOpenAutoFocus={event => {
        if (mode !== "existing" || target || call.unconfirmed) return;
        const picker = document.getElementById(unitPickerId);
        if (picker) {
          event.preventDefault();
          picker.focus();
        }
      }}
      size="lg"
      title={<span className="[overflow-wrap:anywhere]">{deviceTitle(device)}</span>}
      description={<span className="[overflow-wrap:anywhere]">
        {[device.areaName ?? "No Home Assistant area", device.manufacturer, device.model].filter(Boolean).join(" · ")}
      </span>}
      footer={
        <>
          {(call.error || preferenceChanged) && <div className="flex basis-full flex-wrap items-center gap-2">
            <p role="alert" className="min-w-0 flex-1 text-sm font-medium text-overdue">
              {preferenceChanged
                ? (inResults ? "Reading preferences changed. Refresh to choose connections again."
                  : "This device left the results. Close and search for the device to review it again.")
                : call.error}
            </p>
            {inResults && !call.unconfirmed && <Button size="sm" className="max-md:min-h-11" disabled={call.pending} onClick={() => {
              call.reset();
              setRechecking(true);
              refresh(() => router.refresh());
            }}>Refresh choices</Button>}
          </div>}
          <Button variant="ghost" className="max-md:min-h-11" onClick={close} disabled={call.pending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            className="max-md:min-h-11"
            loading={call.pending}
            disabled={
              preferenceBusy || preferenceChanged || refreshing || rechecking || (!linkDevice && !chosen.length) ||
              (mode === "new" && (!name.trim() || !locationId)) ||
              (mode === "existing" && !target)
            }
            onClick={() =>
              call.run({
                deviceId: device.deviceId,
                review: { accountId, linkedAssetId: device.linkedAssetId, deviceKey: device.reviewKey,
                  targetKey: target?.reviewKey, locationId: device.suggestedLocationId,
                  source: device.suggestedLocationSource, service: isService },
                existingAssetId: mode === "existing" ? existingAssetId : null,
                name: mode === "new" ? name : (target?.label.trim().slice(0, 200) || "Device"),
                category,
                manufacturer: mode === "new" ? device.manufacturer : null,
                modelName: mode === "new" ? device.model : null,
                locationId: mode === "existing" || locationId === NO_LOCATION ? null : locationId,
                isVirtual: isService,
                linkDevice,
                entities: chosen,
                idempotencyKey: call.idempotencyKey,
              })
            }
          >
            {call.unconfirmed ? "Confirm import" : mode === "new" ? (possible ? "Create separate" : "Create and link") : "Link it"}
          </Button>
        </>
      }
    >
      <fieldset disabled={preferenceBusy || preferenceChanged || refreshing || call.pending || call.unconfirmed} className="flex min-w-0 flex-col gap-4">
        <p className="text-xs text-ink-2 [overflow-wrap:anywhere]">
          {device.matchedReading ? readingExplanation(device)
            : <span className="font-mono">{deviceReference(device, entities)}</span>}
        </p>
        {refreshing ? <p role="status">Refreshing connections…</p> : rechecked && (
          <p role="status" className="rounded-md bg-accent-soft p-3 text-sm">Review the updated details and choose which connections to add.</p>
        )}
        {isService && <p className="text-sm text-ink-2">This software integration has no physical location.</p>}
        {device.owners.length > 0 && <p className="text-sm text-ink-2 [overflow-wrap:anywhere]">
          Already linked to {device.owners.map(owner =>
            [owner.name, assets.find(unit => unit.value === owner.id)?.reference].filter(Boolean).join(" · ")).join(", ")}.
          {(mode === "new" || (target && !device.owners.some(owner => owner.id === target.value))) &&
            " Adding another unit will share this device."}
        </p>}
        {possible && target?.value !== possible.id && <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-accent-soft p-3 text-sm [overflow-wrap:anywhere]">
          <div className="min-w-0">
            <p className="font-semibold">{possible.name}</p>
            <p>Same make and model in {possible.room}. Is it the same unit?</p>
          </div>
          <Button size="sm" className="max-md:min-h-11" onClick={() => chooseTarget("existing", possible.id)}>Use existing</Button>
        </div>}
        <RadioGroup
          ariaLabel="What to do with this device"
          orientation="horizontal"
          className="grid grid-cols-2 gap-3 rounded-lg bg-surface-2 px-2 py-1 text-sm sm:gap-4"
          value={mode}
          onValueChange={value => { if (value !== mode) chooseTarget(value as "new" | "existing", existingAssetId); }}
          options={[
            { value: "new", label: "Create new equipment" },
            {
              value: "existing",
              label: "Link existing equipment",
              hint: assets.length === 0 ? "No equipment recorded yet." : undefined,
              disabled: assets.length === 0,
            },
          ]}
        />

        {mode === "existing" ? (
          <Field id={unitPickerId} label="Which unit" required
            help={target
              ? [target.hint, "Keeps its name, location and history."].filter(Boolean).join(" · ")
              : "Search by name, location, manufacturer or model."}>
            {({ id, describedBy }) => (
              <Select
                id={id}
                describedBy={describedBy}
                value={existingAssetId}
                onValueChange={id => { if (id !== existingAssetId) chooseTarget("existing", id); }}
                placeholder="Choose equipment…"
                options={options}
              />
            )}
          </Field>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Name"
              required
              className="sm:col-span-2"
              help="Prefilled from Home Assistant. Change it to whatever you actually call the thing."
            >
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              )}
            </Field>
            <Field label="Category" required>
              {({ id }) => (
                <Select
                  id={id}
                  value={category}
                  onValueChange={(value) => setCategory(value as AssetCategory)}
                  options={ASSET_CATEGORIES.map((entry) => ({
                    value: entry,
                    label: CATEGORY_LABEL[entry],
                  }))}
                />
              )}
            </Field>
            <Field
              label="Location"
              help={
                differentRoom
                  ? `You started in ${destination.label}. Home Assistant maps this device to ${device.suggestedLocationName}. Choose where this unit belongs.`
                  : destination
                    ? `From your selection in ${destination.label}. You can change it for this unit.`
                    : isService
                  ? "A software unit has no room."
                  : device.suggestedLocationSource === "confirmed"
                    ? `From the confirmed mapping for the “${device.areaName}” area.`
                    : device.suggestedLocationSource === "suggested"
                      ? `Suggested from the “${device.areaName}” area — that mapping is not confirmed yet, so check it.`
                      : "The area has no mapping, so nothing is preselected."
              }
            >
              {({ id, describedBy }) => (
                <Select
                  id={id}
                  describedBy={describedBy}
                  disabled={isService}
                  value={locationId}
                  placeholder="Choose a location…"
                  onValueChange={setLocationId}
                  options={[{ value: NO_LOCATION, label: "No location" }, ...locations]}
                />
              )}
            </Field>
          </div>
        )}

        {mode === "new" && !linkDevice && !chosen.length && <p className="text-sm text-stale" role="status">Choose the device or at least one reading to link.</p>}
        {(mode === "new" || target) && <details open={mode === "existing" || rechecked} className="min-w-0 border-t border-line pt-3">
          <summary className="cursor-pointer py-3 text-sm font-medium max-md:min-h-11 md:py-2">
            Connections · {[linkDevice && "Whole device", chosen.length === 1 && chosen[0]?.role === "battery_level"
              ? "Battery level" : chosen.length > 0 && `${chosen.length} selected`].filter(Boolean).join(" + ") || "Choose readings"}
          </summary>
          <div className="flex flex-col gap-3 pt-2">
          {wholeLinked ? <p className="text-sm text-ink-2">Whole device already linked. Choose a reading to add.</p> : <Checkbox
            checked={linkDevice}
            onCheckedChange={(checked) => setLinkDevice(checked === true)}
            label="Link the whole device"
            hint="Includes supported readings and controls even if individual readings change."
          />}
          {target?.primaryKind === "device" && chosen.some(entity => entity.role === "primary") &&
            <p className="text-sm text-stale" role="status">The selected reading will become primary. The device will stay connected.</p>}

          <h3 className="text-xs font-medium uppercase tracking-[0.06em] text-ink-3">
            Individual readings and controls
          </h3>
          {entities.length === 0 ? (
            <p className="text-sm text-ink-3">
              No individual readings or controls are available with these filters.
            </p>
          ) : (
            <ul aria-label="Individual readings and controls" className="flex list-none flex-col divide-y divide-line rounded-md border border-line">
              {readingOrder(entities, device.matchedReadingRegistryId).map((entity) => (
                <li
                  key={entity.registryId}
                  className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 px-3 py-2 sm:grid-cols-[minmax(0,1fr)_auto_11rem] max-md:[&>button]:min-h-11"
                >
                  <span className="col-span-2 flex min-w-0 flex-col [overflow-wrap:anywhere] sm:col-span-1">
                    <span className="text-xs font-medium text-ink">{entity.name ?? entity.deviceClass ?? entity.domain}</span>
                    <span className="break-all font-mono text-xs text-ink-3">{entity.entityId}</span>
                    <EntityStatusBadges entity={entity} matched={entity.registryId === device.matchedReadingRegistryId} />
                    <span className="text-xs text-ink-3">
                      {[
                        entity.name,
                        entity.deviceClass,
                        entity.state === null
                          ? "no reading cached"
                          : `${entity.state}${entity.unitOfMeasurement === null ? "" : ` ${entity.unitOfMeasurement}`}`,
                        entity.entityCategory,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                    {LIVENESS_NOTE[entity.liveness ?? "unmeasured"] ? (
                      // `text-stale`, a real token — `text-warning` does not exist, so this note
                      // rendered in the same grey as the metadata line above it. The glyph means
                      // the note still reads as a warning without the colour.
                      <span className="flex items-start gap-1.5 text-xs text-stale">
                        <span aria-hidden="true">&#9888;</span>
                        <span>{LIVENESS_NOTE[entity.liveness ?? "unmeasured"]}</span>
                      </span>
                    ) : null}
                    {entity.linkedAssetName === undefined ? null : (
                      <span className="text-xs text-ink-3">
                        already linked to {entity.linkedAssetName}
                      </span>
                    )}
                  </span>
                  <IgnoreButton accountId={accountId} ignored={entity.ignored} onBusyChange={setPreferenceBusy}
                    onDone={() => setPreferenceChanged(true)} targets={[{ kind: "entity", registryId: entity.registryId }]}/>
                  {target && entity.linkedAssetIds?.includes(target.value) ?
                    <Badge tone="ok" size="sm">Already linked</Badge> : !entity.ignored && <span className="min-w-0">
                    <Select
                      ariaLabel={`Role for ${entity.entityId}`}
                      selectSize="sm"
                      value={roles[entity.registryId] ?? NO_ROLE}
                      onValueChange={(value) =>
                        setRoles((current) => setRole(current, entity.registryId, value))
                      }
                      options={[
                        { value: NO_ROLE, label: "Do not link" },
                        ...HA_LINK_ROLES.filter(role => !(role === "primary" && target?.primaryKind === "entity")
                          && (role !== "battery_level" || (!target?.hasBattery && isBatteryPercentage(entity)))).map((role) => ({
                          value: role,
                          label: HA_LINK_ROLE_LABEL[role],
                          hint: HA_LINK_ROLE_HELP[role],
                        })),
                      ]}
                    />
                  </span>}
                </li>
              ))}
            </ul>
          )}
          {mode === "new" && <p className="text-xs leading-5 text-ink-3">
            Choose one primary reading to represent the unit. Battery alerts use the selected battery level.
          </p>}
          </div>
        </details>}
      </fieldset>
    </Dialog>
  );
}

/** Only suggest an unambiguous, eligible percentage sensor. */
function defaultRoles(entities: readonly BrowserEntity[]): Record<string, string> {
  const batteries = entities.filter(entity => isBatteryPercentage(entity) &&
    !entity.ignored && !entity.disabledBy && !entity.hiddenBy);
  const battery = batteries.length === 1 ? batteries[0] : undefined;
  return battery && !battery.linkedAssetName ? { [battery.registryId]: "battery_level" } : {};
}

/** Selecting a unique role moves it instead of leaving the form in a state the server must reject. */
function setRole(
  current: Readonly<Record<string, string>>,
  registryId: string,
  role: string,
): Record<string, string> {
  const next = { ...current };
  if (role === "primary" || role === "battery_level") {
    for (const [otherRegistryId, otherRole] of Object.entries(next)) {
      if (otherRegistryId !== registryId && otherRole === role) next[otherRegistryId] = NO_ROLE;
    }
  }
  next[registryId] = role;
  return next;
}
