"use client";

import { IgnoreButton } from "@/features/ha/ReviewControls";
import { createdEquipmentHubHref } from "../../equipment/new/links";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useTransition, type RefObject } from "react";
import { ChevronRight, Cpu, Search, X } from "lucide-react";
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
import { ImportSelection } from "./ImportSelection";
import { chooseReading, deviceReference, duplicateNames, needsReview, suggestedCategory, type PickedDevice } from "./importBatch";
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
  possible?: { id: string; name: string; room: string };
  matchedReading: string | null;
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
  originalName: string | null;
  deviceClass: string | null;
  unitOfMeasurement: string | null;
  entityCategory: string | null;
  state: string | null;
  liveness: "live" | "restored" | "unavailable" | "unknown" | "no_state" | null;
  liveState: string | null;
  disabledBy: string | null;
  hiddenBy: string | null;
  linkedAssetName: string | null;
  linkedAssetIds: string[];
}

export interface Choice {
  value: string;
  label: string;
  hint?: string;
}
type ImportTarget = Choice & { reviewKey: string; primaryKind: string | null; hasBattery: boolean };

function availableForImport(device: BrowserDevice) {
  return !device.ignored && device.linkedAssetId === null;
}

/**
 * Browse the cached Home Assistant registry and turn a device into equipment.
 *
 * Everything shown here comes from the **cache**, not from Home Assistant: the web process has no
 * socket (§7.1). So this page works while HA is down, and what it shows is exactly as fresh as the
 * last sync — which the connection block above states rather than hides.
 *
 * Diagnostic entities are included because useful readings such as battery level commonly use that
 * category. Disabled or hidden entities remain out by default; the toggle says how many devices
 * that hides.
 */
export function RegistryBrowser({
  accountId,
  destination,
  groups,
  deviceCount,
  hiddenDeviceCount,
  deadDeviceCount,
  livenessUnmeasured,
  cacheEmpty,
  includeHidden,
  showDead,
  query,
  locations,
  assets,
  entitiesByDevice,
}: {
  accountId: string;
  destination?: Choice;
  groups: readonly BrowserFloor[];
  deviceCount: number;
  hiddenDeviceCount: number;
  deadDeviceCount: number;
  /** No state snapshot has measured liveness yet, so nothing may be claimed about it. */
  livenessUnmeasured: boolean;
  cacheEmpty: boolean;
  includeHidden: boolean;
  showDead: boolean;
  query: string;
  locations: readonly Choice[];
  assets: readonly ImportTarget[];
  /** Entities per device, pre-loaded for the devices on this page. */
  entitiesByDevice: Record<string, BrowserEntity[]>;
}) {
  const router = useRouter();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [selected, setSelected] = useState<Map<string, PickedDevice>>(() => new Map());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [hideImported, setHideImported] = useState(!!destination);
  const [draftQuery, setDraftQuery] = useState(query);
  const [navigating, navigate] = useTransition();
  const filtering = navigating || query !== draftQuery;
  const locked = bulkBusy || unconfirmed || filtering;
  /**
   * The filter values as of *now*, read at the moment the debounced push fires.
   *
   * `push` used to close over the props, so a search typed and then a toggle flipped within the
   * debounce window pushed the toggle's previous value straight back.
   */
  const latest = useRef({ query, includeHidden, showDead });
  useEffect(() => {
    latest.current = { query, includeHidden, showDead };
  }, [query, includeHidden, showDead]);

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

  const select = useCallback((devices: BrowserDevice[], checked: boolean) => {
    setSelected(previous => {
      const next = new Map(previous);
      for (const device of devices) {
        if (!checked) next.delete(device.deviceId);
        else if (!next.has(device.deviceId)) next.set(device.deviceId, {
          device, reference: deviceReference(device, entitiesByDevice[device.deviceId] ?? []), category: suggestedCategory(device, entitiesByDevice[device.deviceId] ?? []), readings: [],
        });
      }
      return next;
    });
  }, [entitiesByDevice]);

  const importedDeviceCount = useMemo(
    () =>
      groups.reduce(
        (count, floor) =>
          count +
          floor.areas.reduce(
            (areaCount, area) =>
              areaCount + area.devices.filter((device) => device.linkedAssetId !== null).length,
            0,
          ),
        0,
      ),
    [groups],
  );
  const visibleGroups = useMemo(() => {
    const matchesDestination = (area: BrowserFloor["areas"][number]) =>
      destination && area.devices.some(device => device.suggestedLocationId === destination.value);
    const results = groups.flatMap(floor => {
      const areas = floor.areas.flatMap(area => {
        const devices = area.devices.filter(device =>
          (!hideImported || device.linkedAssetId === null) && (!destination || device.entryType !== "service"));
        return devices.length ? [{ ...area, devices, available: devices.filter(availableForImport) }] : [];
      });
      if (destination) areas.sort((a, b) => Number(matchesDestination(b)) - Number(matchesDestination(a)));
      return areas.length ? [{ ...floor, areas }] : [];
    });
    if (destination) results.sort((a, b) => Number(b.areas.some(matchesDestination)) - Number(a.areas.some(matchesDestination)));
    return results;
  }, [groups, hideImported, destination]);
  const visible = useMemo(() => new Map(visibleGroups.flatMap(floor =>
    floor.areas.flatMap(area => area.devices.map(device => [device.deviceId, device] as const)))), [visibleGroups]);
  const visibleDeviceCount = visible.size;
  const needsReference = useMemo(() => duplicateNames(visible.values()), [visible]);
  // During a debounced search the rows can still belong to the previous query.
  const matchingAreas = !destination && query.trim() && !filtering
    ? visibleGroups.flatMap(floor => floor.areas.filter(area => area.available.length > 0))
    : [];

  const push = useCallback(
    (next: { q?: string; hidden?: boolean; dead?: boolean }) => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      const current = latest.current;
      const params = new URLSearchParams(window.location.search);
      for (const key of ["q", "hidden", "dead"]) params.delete(key);
      const q = next.q === undefined ? current.query : next.q;
      const hidden = next.hidden === undefined ? current.includeHidden : next.hidden;
      const dead = next.dead === undefined ? current.showDead : next.dead;
      if (q !== "") params.set("q", q);
      if (hidden) params.set("hidden", "1");
      if (dead) params.set("dead", "1");
      pushedQuery.current = q;
      latest.current = { query: q, includeHidden: hidden, showDead: dead };
      const search = params.toString();
      navigate(() => router.replace(
        search === "" ? "/settings/home-assistant" : `/settings/home-assistant?${search}`,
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
        if (window.location.pathname === "/settings/home-assistant") push({ q: value });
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
  const deviceRows = useMemo(() =>
    visibleGroups.map((floor) => (
      <div key={floor.floorId ?? "__none"} className="flex flex-col gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-ink-3">
          {floor.floorName}
        </h3>
        {floor.areas.map((area) => (
          <div key={area.areaId ?? "__none"} className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <h4 className="text-sm font-medium text-ink-2">{area.areaName}</h4>
              {!destination && <SelectAvailable name={area.areaName} devices={area.available} disabled={locked}
                selected={selected} select={select} />}
            </div>
            <ul className="flex list-none flex-col divide-y divide-line rounded-md border border-line">
              {area.devices.map((device) => (
                <DeviceRow key={device.deviceId} device={device} accountId={accountId}
                  destination={destination} locations={locations} assets={assets}
                  entities={entitiesByDevice[device.deviceId] ?? EMPTY_ENTITIES}
                  showReference={needsReference(device) && !device.matchedReading}
                  locked={locked} picked={selected.get(device.deviceId)} select={select} updateRole={updateRole} />
              ))}
            </ul>
          </div>
        ))}
      </div>
    )),
    [visibleGroups, accountId, destination, selected, locked, select, updateRole, needsReference, entitiesByDevice, locations, assets],
  );

  if (cacheEmpty && !selected.size) {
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
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <label className="flex items-center gap-2 sm:w-72">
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
        <details className="max-w-prose">
          <summary className="cursor-pointer py-2 text-sm font-medium">
            Device filters
            <span role="status" className="ml-2 text-xs font-normal text-ink-2">
              {filtering ? "Updating…" : `${visibleDeviceCount} shown${hideImported ? " · New devices" : ""}`}
            </span>
          </summary>
          <div className="flex flex-col gap-3">
          <Switch
            checked={hideImported}
            disabled={bulkBusy}
            onCheckedChange={setHideImported}
            label="Hide already imported"
            hint={
              importedDeviceCount === 0
                ? "No devices in these results are already imported."
                : `${importedDeviceCount} already imported device(s) in these results.`
            }
          />
          <Switch
            checked={includeHidden}
            disabled={bulkBusy || navigating}
            onCheckedChange={(checked) => push({ q: draftQuery, hidden: checked })}
            label="Show disabled and hidden things"
            hint={
              hiddenDeviceCount === 0
                ? "Nothing is being hidden right now."
                : `${hiddenDeviceCount} device(s) are hidden because the device, or everything it exposes, is disabled or hidden in Home Assistant.`
            }
          />
          <Switch
            checked={showDead}
            disabled={bulkBusy || navigating}
            onCheckedChange={(checked) => push({ q: draftQuery, dead: checked })}
            label="Show things Home Assistant is not providing"
            hint={
              deadDeviceCount > 0
                ? `${deadDeviceCount} device(s) hidden because nothing they expose is live — a restored entity is one Home Assistant still lists but no integration provides. Clean those up in Home Assistant, or turn this on if something here is only temporarily offline.`
                : livenessUnmeasured
                  ? // Nothing has been hidden, but nothing has been *checked* either: after a
                    // registry-only sync every `live_at_ms` is null, and "everything is live" would
                    // be a claim about a measurement that has not happened (rule 8).
                    "Liveness has not been measured yet, so nothing has been hidden on those grounds — the worker records it on its first state snapshot."
                  : "Every device listed has at least one live entity."
            }
          />
          </div>
        </details>
      </div>

      {matchingAreas.length > 1 && <SelectAvailable devices={matchingAreas.flatMap(area => area.available)}
        disabled={locked} selected={selected} select={select} />}
      {visibleDeviceCount === 0 ? (
        <p className="text-sm text-ink-3">
          {destination ? "No devices match. Clear the search or check Device filters for previously imported or offline devices."
            : deviceCount > 0 && hideImported
            ? "Every matching device is already imported. Turn off Hide already imported to see them."
            : "No device matches. Clear the search, or turn on disabled and hidden things."}
        </p>
      ) : (
        deviceRows
      )}
      {!destination && <ImportSelection accountId={accountId} selected={selected} current={visible}
        entities={entitiesByDevice} onChange={setSelected} busy={bulkBusy} filtering={filtering} onUnconfirmed={setUnconfirmed}
        onBusy={busy => {
          setBulkBusy(busy);
          if (busy && timer.current !== null) clearTimeout(timer.current);
        }} />}
    </div>
  );
}

const EMPTY_ENTITIES: readonly BrowserEntity[] = [];

// Selecting a reading changes only that device's entry. New registry data and
// filter locks still propagate to every affected row.
const DeviceRow = memo(function DeviceRow({
  device, accountId, destination, locations, assets, entities, showReference, locked, picked, select, updateRole,
}: Omit<ImportDialogProps, "disabled"> & {
  showReference: boolean;
  locked: boolean;
  picked?: PickedDevice;
  select: (devices: BrowserDevice[], checked: boolean) => void;
  updateRole: (device: BrowserDevice, entity: BrowserEntity, role: HaLinkRole | null) => void;
}) {
  return (
    <li
      className="grid scroll-mb-24 grid-cols-[1.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-3 py-2.5 sm:grid-cols-[2.75rem_minmax(0,1fr)_auto]"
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
            Select {device.nameByUser ?? device.name ?? device.deviceId} for bulk
            import
          </label>
          <Checkbox
            id={`select-${device.deviceId}`}
            className="after:absolute after:inset-y-0 after:-left-3 after:w-11 after:content-['']"
            describedBy={showReference ? `reference-${device.deviceId}` : undefined}
            checked={!!picked}
            disabled={locked}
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
          {device.nameByUser ?? device.name ?? device.deviceId}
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
        {device.owners.map(owner => locked ? (
          <span key={owner.id} className="inline-flex min-h-11 items-center text-xs text-ink-3 sm:min-h-8">
            Already {owner.name}
          </span>
        ) : (
          <Link key={owner.id} href={`/equipment/${owner.id}?tab=connections`}
            scroll={false} prefetch={false}
            className="inline-flex min-h-11 min-w-0 items-center rounded-sm text-xs font-medium text-accent-text underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring sm:min-h-8">
            Already {owner.name}
          </Link>
        ))}
        {showReference && <span id={`reference-${device.deviceId}`}
          className="basis-full font-mono text-xs text-ink-2">
          {deviceReference(device, entities)}
        </span>}
        {device.possible && <span className="basis-full text-xs font-medium text-accent-text [overflow-wrap:anywhere]">
          Already recorded? {device.possible.name} · {device.possible.room}
        </span>}
        {device.matchedReading && <span className="basis-full text-xs text-ink-2 [overflow-wrap:anywhere]">
          Matched reading · {device.matchedReading}
        </span>}
      </span>
      <span className="col-span-2 flex shrink-0 flex-wrap items-center justify-end gap-1 sm:col-span-1">
        {!destination && <IgnoreButton disabled={locked || !!picked} accountId={accountId} ignored={device.ignored} targets={[{ kind: "device", registryId: device.deviceId }]}/>}
        <ImportDialog
          key={accountId}
          accountId={accountId}
          destination={destination}
          device={device}
          entities={entities}
          locations={locations}
          assets={assets}
          disabled={locked || !!picked}
        />
      </span>
      {picked && (
        <div className="col-span-2 min-w-0 sm:col-start-2">
          <BulkEntityChoices
            deviceName={device.nameByUser ?? device.name ?? device.deviceId}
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
    className={acrossAreas ? "min-h-11 self-start md:min-h-9" : undefined}
    aria-label={acrossAreas ? undefined : `${label} devices in ${name}`}
    onClick={() => select(devices, !all)}>
    {acrossAreas ? `${label} matches` : label}
  </Button>;
}

function EntityStatusBadges({ entity }: { entity: BrowserEntity }) {
  const state = entity.liveness;
  const label = state === "unavailable" ? "Unavailable" : state === "unknown" ? "Unknown" : state === "restored" ? "Restored" : state === "no_state" ? "No state" : null;
  return <span className="flex flex-wrap gap-1">
    {entity.disabledBy ? <Badge tone="neutral" size="sm">Disabled</Badge> : null}
    {entity.hiddenBy ? <Badge tone="neutral" size="sm">Hidden</Badge> : null}
    {label ? <Badge tone="stale" size="sm">{label}</Badge> : null}
  </span>;
}

function BulkEntityChoices({ deviceName, entities, selected, disabled, onRoleChange }: {
  deviceName: string;
  entities: readonly BrowserEntity[];
  selected: PickedDevice;
  disabled: boolean;
  onRoleChange: (entity: BrowserEntity, role: HaLinkRole | null) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const roles = new Map(selected.readings.map(reading => [reading.registryId, reading.role]));
  return (
    <details className="rounded-sm bg-surface-2 px-2.5 text-sm" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer py-2 text-accent-text">
        {roles.size ? `${roles.size} selected · Edit connections` : "Choose readings or controls"}
      </summary>
      {expanded && <div className="pb-2">
      <p className="mb-2 text-xs leading-5 text-ink-2">
        {deviceName} is already selected. Add any readings you need. Only one can be primary and one can monitor battery level.
      </p>
      {entities.length === 0 ? (
        <p className="text-xs text-ink-3">No visible entities are available for this device.</p>
      ) : (
        <ul className="grid list-none grid-cols-[repeat(auto-fit,minmax(min(100%,26rem),1fr))] gap-3">
          {entities.map((entity) => (
            <li key={entity.registryId} className="grid min-w-0 grid-cols-1 items-start gap-2 sm:grid-cols-[minmax(0,1fr)_11rem]">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-ink" title={entity.name ?? entity.originalName ?? entity.deviceClass ?? entity.domain}>{entity.name ?? entity.originalName ?? entity.deviceClass ?? entity.domain}</span>
                <span className="block truncate font-mono text-xs text-ink-3" title={entity.entityId}>{entity.entityId}</span>
                <EntityStatusBadges entity={entity} />
              </span>
              <span className="min-w-0 w-full">
                <Select
                  ariaLabel={`Role for ${entity.entityId}`}
                  selectSize="sm"
                  disabled={disabled || entity.ignored}
                  value={roles.get(entity.registryId) ?? NO_ROLE}
                  onValueChange={role => onRoleChange(entity, role === NO_ROLE ? null : role as HaLinkRole)}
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
  disabled?: boolean;
};

// Keep the same button for focus restoration. Only visited devices need an
// editor and a save key. Reopen an unconfirmed submission with both intact.
function ImportDialog(props: ImportDialogProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const transition = useTransition();
  const [visit, setVisit] = useState<{ key: number; open: boolean; resume?: BrowserDevice }>({ key: 0, open: false });
  const device = visit.resume ?? props.device;
  function show() {
    if (visit.open) return;
    setVisit(visit.resume ? { ...visit, open: true } : { key: visit.key + 1, open: true });
  }
  return <>
    <Button ref={trigger} aria-haspopup="dialog" aria-expanded={visit.open} onClick={show}
      variant="secondary" size="sm" disabled={props.disabled || transition[0]}
      iconTrailing={<ChevronRight aria-hidden="true" />}
      aria-label={`${device.linkedAssetId === null ? "Import" : "Link more to"} ${device.nameByUser ?? device.name ?? device.deviceId}`}>
      {device.linkedAssetId === null ? "Import" : "Link more"}
    </Button>
    {visit.key > 0 && <ImportEditor key={visit.key} current={props} trigger={trigger}
      open={visit.open} transition={transition}
      onClose={resume => setVisit({ key: visit.key, open: false, resume })} />}
  </>;
}

function ImportEditor({ current: props, trigger, open, onClose, transition }: {
  current: ImportDialogProps;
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
  const { accountId, destination, device, entities, locations, assets } = review ?? props;
  const [refreshing, refresh] = transition;
  const isService = device.entryType === "service";
  const freshDevice = !device.owners.length;
  const [mode, setMode] = useState<"new" | "existing">(freshDevice ? "new" : "existing");
  const [existingAssetId, setExistingAssetId] = useState(device.owners.length === 1 ? device.linkedAssetId ?? "" : "");
  const [name, setName] = useState(device.nameByUser ?? device.name ?? "");
  const [category, setCategory] = useState<AssetCategory>(() => suggestedCategory(device, entities));
  const differentRoom = destination && device.suggestedLocationSource === "confirmed" &&
    destination.value !== device.suggestedLocationId;
  const [locationId, setLocationId] = useState(isService ? NO_LOCATION :
    differentRoom ? "" : (destination?.value ?? device.suggestedLocationId ?? NO_LOCATION));
  const [linkDevice, setLinkDevice] = useState(freshDevice);
  const [roles, setRoles] = useState<Record<string, string>>(() => freshDevice ? defaultRoles(entities) : {});
  const target = mode === "existing" && existingAssetId ? assets.find(asset => asset.value === existingAssetId) : undefined;
  const possible = !differentRoom && device.possible && assets.some(unit => unit.value === device.possible?.id) ? device.possible : undefined;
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
    messages: {
      ha_import_changed: "The device, room or equipment links changed. Refresh the choices before saving.",
      ha_import_in_use: "This device’s equipment links changed. Refresh the choices before saving.",
      ha_import_empty: "Choose a new reading or device connection to add.",
      ha_import_unifi: "UniFi devices are excluded from new equipment imports.",
      ha_link_account_changed: "Sign back into the account that started this import.",
      entity_device_mismatch: "A reading moved to another device. Review your selection before linking.",
      ha_target_inactive: "This equipment is no longer in use. Choose another unit.",
      item_ignored: "Restore ignored items in Home Assistant settings before importing them.",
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
    setReview(props);
    setRoles({});
    setLinkDevice(false);
    if (!props.assets.some(asset => asset.value === existingAssetId)) setExistingAssetId("");
    if (name === (device.nameByUser ?? device.name ?? "")) setName(props.device.nameByUser ?? props.device.name ?? "");
    if (props.device.entryType === "service") setLocationId(NO_LOCATION);
    else if (isService || (locationId !== NO_LOCATION && !props.locations.some(location => location.value === locationId))) setLocationId("");
  }

  function close() {
    if (call.pending || refreshing) return;
    setRechecked(false);
    if (!call.unconfirmed) setReview(null);
    onClose(call.unconfirmed ? device : undefined);
  }

  return (
    <Dialog
      returnFocusRef={trigger}
      open={open}
      onOpenChange={next => { if (!next) close(); }}
      size="lg"
      title={device.nameByUser ?? device.name ?? "Import device"}
      description={[device.manufacturer, device.model].filter(Boolean).join(" · ") || "From Home Assistant"}
      footer={
        <>
          {call.error && <div className="flex basis-full flex-wrap items-center gap-2">
            <p role="alert" className="min-w-0 flex-1 text-sm font-medium text-overdue">{call.error}</p>
            {!call.unconfirmed && <Button size="sm" disabled={call.pending} onClick={() => {
              call.reset();
              setRechecking(true);
              refresh(() => router.refresh());
            }}>Refresh choices</Button>}
          </div>}
          <Button variant="ghost" onClick={close} disabled={call.pending}>
            Cancel
          </Button>
          <Button
            loading={call.pending}
            disabled={
              refreshing || rechecking || (!linkDevice && !chosen.length) ||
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
                name: mode === "new" ? name : (device.nameByUser ?? device.name ?? "Device"),
                category,
                manufacturer: device.manufacturer,
                modelName: device.model,
                locationId: locationId === NO_LOCATION ? null : locationId,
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
      <fieldset disabled={refreshing || call.pending || call.unconfirmed} className="flex min-w-0 flex-col gap-4">
        {refreshing ? <p role="status">Refreshing connections…</p> : rechecked && (
          <p role="status" className="rounded-md bg-accent-soft p-3 text-sm">Review the updated details and choose which connections to add.</p>
        )}
        {isService && <p className="text-sm text-ink-2">This software integration has no physical location.</p>}
        {device.owners.length > 0 && <p className="text-sm text-ink-2 [overflow-wrap:anywhere]">
          Already linked to {device.linkedAssetName}.
          {(mode === "new" || (target && !device.owners.some(owner => owner.id === target.value))) &&
            " Adding another unit will share this device."}
        </p>}
        {possible && <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-accent-soft p-3 text-sm [overflow-wrap:anywhere]">
          <div className="min-w-0">
            <p className="font-semibold">{possible.name}</p>
            <p>Same make and model in {possible.room}. Is it the same unit?</p>
          </div>
          {target?.value === possible.id
            ? <span className="font-medium">Selected · Keeps your details</span>
            : <Button size="sm" variant="secondary" onClick={() => chooseTarget("existing", possible.id)}>Use existing</Button>}
        </div>}
        <RadioGroup
          ariaLabel="What to do with this device"
          value={mode}
          onValueChange={value => { if (value !== mode) chooseTarget(value as "new" | "existing", existingAssetId); }}
          options={[
            { value: "new", label: "Create new equipment from it" },
            {
              value: "existing",
              label: "Link it to equipment I already have",
              hint:
                assets.length === 0
                  ? "No equipment is recorded yet."
                  : "For a device that reports on something you already added by hand.",
              disabled: assets.length === 0,
            },
          ]}
        />

        {mode === "existing" ? (
          <Field label="Which unit" required help={target?.hint}>
            {({ id }) => (
              <Select
                id={id}
                value={existingAssetId}
                onValueChange={id => { if (id !== existingAssetId) chooseTarget("existing", id); }}
                placeholder="Choose equipment…"
                options={assets}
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
          <summary className="cursor-pointer py-2 text-sm font-medium">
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
            <ul className="flex list-none flex-col divide-y divide-line rounded-md border border-line">
              {entities.map((entity) => (
                <li
                  key={entity.registryId}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2"
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-xs font-medium text-ink">{entity.name ?? entity.originalName ?? entity.deviceClass ?? entity.domain}</span>
                    <span className="break-all font-mono text-xs text-ink-3">{entity.entityId}</span>
                    <EntityStatusBadges entity={entity} />
                    <span className="text-xs text-ink-3">
                      {[
                        entity.name ?? entity.originalName,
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
                    {entity.linkedAssetName === null ? null : (
                      <span className="text-xs text-ink-3">
                        already linked to {entity.linkedAssetName}
                      </span>
                    )}
                  </span>
                  <IgnoreButton ignored={entity.ignored} targets={[{ kind: "entity", registryId: entity.registryId }]}/>
                  {target && entity.linkedAssetIds.includes(target.value) ?
                    <Badge tone="ok" size="sm">Already linked</Badge> : <span className="w-44 shrink-0">
                    <Select
                      ariaLabel={`Role for ${entity.entityId}`}
                      selectSize="sm"
                      disabled={entity.ignored}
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
