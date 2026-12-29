"use client";

import { memo, useEffect, useId, useImperativeHandle, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { ChevronRight, X } from "lucide-react";
import { ASSET_CATEGORIES, type AssetCategory } from "@/db/schema";
import { CATEGORY_LABEL, HA_LINK_ROLE_LABEL } from "@/features/assets/labels";
import { IgnoreButton } from "@/features/ha/ReviewControls";
import { importHaDevices } from "@/server/actions/ha/import";
import { ImportedSystem } from "./ImportedSystem";
import { AdoptionRoom, useRoomReview, type AdoptionRoomOption } from "./AdoptionRoom";
import { canPlaceTogether } from "./adoptionGroups";
import { scopedKind } from "./scopedAdoptionGroups";
import { Button, IconButton, Sheet } from "@/ui";
import type { BrowserDevice, BrowserEntity, Choice } from "./RegistryBrowser";
import {
  confirmedRoom, deviceTitle, deviceReference, duplicateNames, importChunks, needsReview, saveChunks, suggestedCategory,
  type ImportProgress, type PickedDevice,
} from "./importBatch";

const errors: Record<string, string> = {
  unauthorized: "Sign in again before importing.",
  invalid_request: "Check the selected devices and readings before trying again.",
  ha_link_account_changed: "The signed-in account changed. Return to the original account to import.",
  ha_import_request_conflict: "This request was already used for different choices. Check Equipment before starting again.",
  ha_import_destination_changed: "The room changed. Clear the selection and review its current location before importing.",
  entity_not_linkable: "A reading is no longer available. Review your selection.",
  entity_device_mismatch: "A reading moved to another device. Review your selection.",
};
const skipReason: Record<string, string> = {
  ignored: "Ignored", already_linked: "Already linked", removed_in_ha: "Removed from Home Assistant",
  not_in_registry: "No longer listed", ha_import_unifi: "UniFi device excluded from new imports",
};

function Category({ label, value, disabled, onChange }: {
  label: string; value: AssetCategory | ""; disabled: boolean; onChange: (choice: AssetCategory) => void;
}) {
  // Native menus keep a whole floor's worth of categories cheap and usable on phones.
  return <select disabled={disabled} aria-label={label} value={value}
    className="min-h-11 max-w-full rounded-md border border-line-strong bg-surface px-2 text-sm text-ink focus-visible:outline-ring disabled:opacity-60 md:min-h-9"
    onChange={event => onChange(event.target.value as AssetCategory)}>
    {!value && <option value="" disabled>Choose a category</option>}
    {ASSET_CATEGORIES.map(key => <option key={key} value={key}>{CATEGORY_LABEL[key]}</option>)}
  </select>;
}

function Summary({ result }: { result: ImportProgress }) {
  return <div className="min-w-0 text-sm text-ink-2">
    <p role="status">{result.created || !result.linked ? `${result.created} ${result.uncertain ? "confirmed" : "added to Equipment"}` : ""}
      {result.linked ? `${result.created ? " · " : ""}${result.linked} linked to existing equipment` : ""}
      {result.skipped.length ? ` · ${result.skipped.length} skipped` : ""}
      {result.remaining.length ? ` · ${result.remaining.length} still selected` : ""}</p>
    {result.skipped.length > 0 && <details>
      <summary className="cursor-pointer text-accent-text">Why devices were skipped</summary>
      <ul className="max-h-28 overflow-y-auto [overflow-wrap:anywhere]">
        {result.skipped.map(({ device, reason }) => <li key={device.deviceId}>{deviceTitle(device)} · {skipReason[reason] ?? "Check device"}</li>)}
      </ul>
    </details>}
  </div>;
}

export const ImportSelection = memo(function ImportSelection({
  accountId, selected, current, registry, rooms, destination, scopedTargets, reviewedDestination, entities, busy, filtering,
  onBusy, onChange, onUnconfirmed, startReview, onReceipt,
}: {
  accountId: string;
  rooms: readonly AdoptionRoomOption[];
  destination?: Choice;
  reviewedDestination?: PickedDevice["placement"];
  scopedTargets?: ReadonlySet<string>;
  startReview: RefObject<(() => void) | null>;
  onReceipt: (active: boolean) => void;
  selected: Map<string, PickedDevice>;
  current: Map<string, BrowserDevice>;
  registry: ReadonlyMap<string, BrowserDevice>;
  entities: Record<string, BrowserEntity[]>;
  busy: boolean;
  filtering: boolean;
  onBusy: (busy: boolean) => void;
  onUnconfirmed: (held: boolean) => void;
  onChange: (next: Map<string, PickedDevice>) => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [last, setLast] = useState<{ picks: typeof selected; outcome: ImportProgress } | null>(null);
  // Edits in the device list after a partial import stay in the same review.
  // Starting from an empty selection always starts a new receipt.
  if (last && last.picks !== selected) {
    setLast(last.picks.size && selected.size && last.outcome.confirmed?.length && !last.outcome.uncertain
      ? { picks: selected, outcome: { ...last.outcome, failure: undefined, remaining: [...selected.values()] } }
      : null);
  }
  const result = last?.picks === selected ? last.outcome : null;
  const [done, setDone] = useState(0);
  const running = useRef(false);
  const returnTo = useRef<HTMLButtonElement>(null);
  const reviewId = useId();
  const lastFocusedDevice = useRef<string | null>(null);
  const picks = [...selected.values()];
  const uncertain = result?.uncertain;
  const placement = useRoomReview(accountId, picks, rooms, open && !uncertain);
  const roomFieldId = reviewId + "-room";
  const needsReference = duplicateNames(picks.map(row => row.device));
  const destinationRoom = destination && rooms.find(room => room.value === destination.value &&
    (!reviewedDestination || (room.value === reviewedDestination.value && room.reviewKey === reviewedDestination.reviewKey)));
  const destinationChanged = !!reviewedDestination && !destinationRoom;
  // A refresh may move a device to another confirmed room while still calling it ready.
  // For a destination review, even reloading a changed row must respect the original room.
  const compatible = (row: PickedDevice, device: BrowserDevice) => !scopedTargets ||
    (!!row.guided && (!destination || !!destinationRoom) &&
      scopedKind(device, scopedTargets, destination?.value) === row.guided);
  // A changed device can also have a pending match. Count and visit it only once.
  const changed = new Set(picks.filter(row => {
    const latest = registry.get(row.device.deviceId);
    return needsReview(row, latest) || !compatible(row, latest ?? row.device) ||
      placement.blocked.get(row.device.deviceId) === "changed";
  }));
  const roomConflict = (row: PickedDevice) => row.guided === "place" &&
    (placement.required || placement.blocked.has(row.device.deviceId));
  const decisions = picks.flatMap((row, index) =>
    changed.has(row) || roomConflict(row) || (row.device.possible && !row.matchChoice) ? [index] : []);
  const creating = new Set(picks.filter(row =>
    !changed.has(row) && !roomConflict(row) && (!row.device.possible || row.matchChoice === "separate")));
  const links = picks.length - decisions.length - creating.size;
  const outside = picks.filter(row => !current.has(row.device.deviceId)).length;
  const locked = busy || !!uncertain;
  useImperativeHandle(startReview, () => () => {
    lastFocusedDevice.current = null;
    placement.retry();
    setOpen(true);
  });
  const receiptShown = !picks.length && !!result;
  useEffect(() => onReceipt(receiptShown), [onReceipt, receiptShown]);

  function nextDecision() {
    const previous = picks.findIndex(row => row.device.deviceId === lastFocusedDevice.current);
    const index = decisions.find(candidate => candidate > previous) ?? decisions[0];
    if (index === undefined) return;
    const button = document.getElementById(placement.required && rooms.length ? roomFieldId : `${reviewId}-action-${index}`);
    if (!button) return;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: "center" });
  }

  function edit(next: Map<string, PickedDevice>) {
    if (busy) return;
    if (!next.size) setOpen(false);
    // Keep confirmed chunks during a correction in the same review. Clearing an
    // uncertain save ends that review without implying the import was complete.
    setLast(result && !uncertain && result.confirmed?.length
      ? { picks: next, outcome: { ...result, failure: undefined, remaining: [...next.values()] } }
      : null);
    onUnconfirmed(false);
    onChange(next);
  }
  function changeOne(id: string, value?: PickedDevice) {
    const next = new Map(selected);
    if (value) next.set(id, value);
    else next.delete(id);
    edit(next);
  }

  async function save() {
    if (running.current || busy || (!uncertain && decisions.length)) return;
    running.current = true;
    onBusy(true);
    setDone(0);
    try {
      const chunks = uncertain ?? importChunks(accountId, picks,
        globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`, reviewedDestination);
      const outcome = await saveChunks(chunks, importHaDevices, setDone, result ?? undefined);
      const next = new Map(outcome.remaining.map(row => [row.device.deviceId, row]));
      setLast({ picks: next, outcome });
      onUnconfirmed(!!outcome.uncertain);
      onChange(next);
      if (!outcome.remaining.length) setOpen(false);
      router.refresh();
    } finally {
      running.current = false;
      onBusy(false);
    }
  }

  if (!picks.length && !result) return null;
  const noPicks = !picks.length;
  return <>
    <div className="sticky bottom-1 z-10 flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-line-strong bg-surface px-3 py-2 shadow-pop max-md:[&>button]:min-h-11">
      {noPicks && result ? <>
        <Summary result={result} />
        <ImportedSystem accountId={accountId} result={result} current={current} filtering={filtering} />
        <IconButton ref={returnTo} label="Dismiss import summary" icon={<X />} onClick={() => setLast(null)} />
      </> : <>
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-semibold">{busy ? `Importing ${done}…` : uncertain ? "Check import" : `${picks.length} selected`}</p>
          {outside > 0 && <p className="text-xs text-ink-2">{outside} outside this view</p>}
          {scopedTargets && !destination && !uncertain && !placement.placing.length && <p className="text-xs text-ink-2">
            {picks[0]?.guided === "match" ? "Possible matches only" : "Ready devices only"}
          </p>}
          {placement.placing.length > 0 && !uncertain && <p className="text-xs text-ink-2">
            {placement.room ? `${placement.room.label} · ${placement.room.hint}` : "Choose room in review"} · Up to 50 unplaced devices
          </p>}
        </div>
        {!uncertain && <Button variant="ghost" size="sm" disabled={busy} onClick={() => edit(new Map())}>Clear</Button>}
        <Button variant="primary" ref={returnTo} disabled={busy || filtering} onClick={() => {
          lastFocusedDevice.current = null;
          if (placement.placing.length) placement.retry();
          setOpen(true);
        }} iconTrailing={<ChevronRight aria-hidden="true" />}>
          Review {picks.length}
        </Button>
      </>}
    </div>
    <Sheet side="right" title="Review equipment" open={open} returnFocusRef={returnTo}
      description={uncertain ? "Confirm the previous import to check what was saved." :
        <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <span role="status" className="vh-tnum text-sm">
            {creating.size} new · {links} {links === 1 ? "link" : "links"} · {decisions.length} to review
          </span>
          {!busy && !destinationChanged && decisions.length > 0 && <Button size="sm" className="max-md:min-h-11" onClick={nextDecision}>
            Next decision
          </Button>}
        </span>}
      onOpenChange={setOpen}
      footer={<>
        {busy && <p role="status" className="mr-auto text-sm">Checked {done} devices</p>}
        {!busy && !noPicks && result && <div className="basis-full"><Summary result={result} /></div>}
        {!busy && result?.failure && <p role="alert" className="basis-full text-sm text-overdue">
          {uncertain && "No confirmation came back. Retry the same batch to check what was saved before continuing. "}
          {errors[result.failure] ?? (!uncertain && "Import stopped. Review the remaining devices and retry.")}
        </p>}
        {uncertain
          ? <Button variant="ghost" className="max-md:min-h-11" disabled={busy} onClick={() => edit(new Map())}>Stop and clear</Button>
          : <Button variant="secondary" className="max-md:min-h-11" disabled={busy} onClick={() => setOpen(false)}>
            {destination ? "Back to devices" : "Keep choosing"}
          </Button>}
        <Button variant="primary" className="max-md:min-h-11" disabled={busy || (!uncertain && decisions.length > 0)} onClick={() => void save()} loading={busy}>
          {uncertain ? "Confirm import" : `Import ${picks.length}`}
        </Button>
      </>}>
      {destination && !uncertain && !placement.placing.length && (destinationRoom
        ? <p className="mb-2 wrap-anywhere text-sm font-medium">{destinationRoom.label} · {destinationRoom.hint}</p>
        : <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 text-sm text-overdue">
          <p id={reviewId + "-destination"}>This room changed or is no longer available. Check the room before importing.</p>
          <Button size="sm" className="max-md:min-h-11" disabled={busy} onClick={() => edit(new Map())}>Clear selection</Button>
        </div>)}
      <p className="mb-3 text-xs leading-5">{picks.some(row => row.guided) &&
        "Each new unit gets a record for manuals, supplies and maintenance. "}
        Whole devices include supported readings and controls. {!placement.placing.length && "Only confirmed rooms are filled in."}</p>
      {placement.placing.length > 0 && !uncertain && <AdoptionRoom id={roomFieldId} review={placement} rooms={rooms}
        disabled={locked} choose={room => {
          edit(new Map(picks.map(row => [row.device.deviceId, row.guided === "place"
            ? { ...row, placement: room, roomConflict: false } : row])));
          placement.retry();
        }} refresh={() => { router.refresh(); placement.retry(); }}
        omit={() => edit(new Map([...selected].filter(([id]) => !placement.blocked.has(id))))} />}
      {outside > 0 && <div className="mb-3 flex flex-wrap items-center justify-between gap-1 rounded-md bg-surface-2 p-2">
        <p>{outside} outside this view</p>
        {!locked && <Button size="sm" className="max-md:min-h-11"
          onClick={() => edit(new Map([...selected].filter(([id]) => current.has(id))))}>Remove hidden</Button>}
      </div>}
      {creating.size > 1 && <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-ink">Category for {creating.size} new units</span>
        <Category label={creating.size === picks.length ? "Category for all devices" : "Category for new equipment"}
          disabled={locked} value=""
          onChange={category => edit(new Map(picks.map(row => [row.device.deviceId, creating.has(row) ? { ...row, category } : row])))}/>
      </div>}
      <ul className="divide-y divide-line">
        {picks.map((row, index) => {
          const { device } = row;
          const id = device.deviceId;
          const latest = registry.get(id);
          const title = deviceTitle(device);
          const room = row.guided === "place" ? placement.room?.label ?? "Choose a room above"
            : confirmedRoom(device) ? device.suggestedLocationName : null;
          const stale = !uncertain && changed.has(row);
          const duplicate = !uncertain && !stale && placement.blocked.get(id) === "check";
          const reload = stale && latest && !latest.linkedAssetId && !latest.ignored && (!row.guided || latest.adoption === row.guided) &&
            compatible(row, latest) && (row.guided !== "place" || canPlaceTogether(latest)) &&
            needsReview({ ...row, changed: false }, latest) ? latest : undefined;
          const actionId = `${reviewId}-action-${index}`;
          const infoId = `${reviewId}-info-${index}`;
          const reasonId = `${reviewId}-reason-${index}`;
          const description = `${infoId} ${reasonId}`;
          const details = [...new Set([!stale && device.areaName === room ? null : device.areaName, device.manufacturer, device.model])]
            .filter(value => value && value !== title).join(" · ");
          return <li key={id} className="space-y-2 py-3 [overflow-wrap:anywhere]"
            onFocusCapture={() => { lastFocusedDevice.current = id; }}>
            <div className="flex items-start justify-between gap-2">
              <div id={infoId} className="min-w-0">
                <h3 className="font-semibold text-ink">{title}</h3>
                {details && <p className="text-xs">{details}</p>}
                {needsReference(device) && <p className="font-mono text-xs">{row.reference}</p>}
                {!current.has(id) && <p className="text-xs text-due">Outside this view</p>}
              </div>
              <IconButton icon={<X />} label={`Remove ${title} from selection`} disabled={locked}
                id={(stale && !reload) || duplicate ? actionId : undefined}
                aria-describedby={stale && destinationChanged ? reviewId + "-destination"
                  : stale || duplicate ? reasonId : needsReference(device) ? infoId : undefined}
                onClick={() => changeOne(id)} />
            </div>
            {duplicate && <p id={reasonId} className="rounded-md bg-surface-2 p-2 text-sm text-overdue">
              Possible duplicate or conflicting link. Check this device separately before adding it here.
            </p>}
            {stale && !destinationChanged && <div className="space-y-2 rounded-md bg-surface-2 p-3 text-sm text-overdue">
              <p id={reasonId}>This device changed in Home Assistant. {reload
                ? "Reload to reset its category, readings and match."
                : "Remove it here and check the device list."}</p>
              {reload && <Button id={actionId} aria-describedby={description} size="sm" className="max-md:min-h-11"
                disabled={busy} onClick={() => changeOne(id, {
                  device: reload, reference: deviceReference(reload, entities[id] ?? []),
                  ...(row.guided && { guided: row.guided }),
                  ...(row.placement && { placement: row.placement }),
                  category: suggestedCategory(reload, entities[id] ?? []), readings: [],
                })}>Reload device</Button>}
            </div>}
            {device.possible && !stale && <div role="group" aria-label={`Possible match for ${title}`}
              className="space-y-2 rounded-md bg-accent-soft p-3 text-sm">
              <p id={reasonId}><strong>{device.possible.name}</strong> has the same make and model in {device.possible.room}.</p>
              <div className="flex flex-wrap gap-2 max-md:[&>button]:min-h-11">
                <Button id={actionId} aria-describedby={description} size="sm" disabled={locked} aria-pressed={row.matchChoice === "existing"}
                  variant={row.matchChoice === "existing" ? "primary" : "secondary"}
                  onClick={() => changeOne(id, { ...row, matchChoice: "existing" })}>Link existing</Button>
                <Button aria-describedby={description} size="sm" disabled={locked} aria-pressed={row.matchChoice === "separate"}
                  variant={row.matchChoice === "separate" ? "primary" : "secondary"}
                  onClick={() => changeOne(id, { ...row, matchChoice: "separate" })}>Create separate</Button>
              </div>
            </div>}
            {!stale && (!device.possible || row.matchChoice === "separate") && <div className="flex flex-wrap items-center justify-between gap-2">
              <p>{device.entryType === "service" ? "Software" : room ?? "No room assigned"}</p>
              <Category label={`Category for ${title}`} value={row.category} disabled={locked}
                onChange={category => changeOne(id, { ...row, category })} />
            </div>}
            {row.readings.map(reading => <div key={reading.registryId} className="flex items-center justify-between gap-2 rounded-md bg-surface-2 px-2">
              <p className="min-w-0 text-xs">{HA_LINK_ROLE_LABEL[reading.role]} · {reading.address}</p>
              <IconButton size="sm" disabled={locked || stale} icon={<X />} label={`Remove ${reading.address}`}
                onClick={() => changeOne(id, { ...row, readings: row.readings.filter(other => other !== reading) })} />
            </div>)}
          </li>;
        })}
      </ul>
      {!destination && !uncertain && <div className="border-t border-line pt-3 max-md:[&>button]:min-h-11">
        <IgnoreButton disabled={busy || changed.size > 0} accountId={accountId} targets={picks.map(row => ({ kind: "device", registryId: row.device.deviceId }))}
          label={`Ignore selected (${picks.length})`} onBusyChange={onBusy} onDone={() => edit(new Map())} />
      </div>}
    </Sheet>
  </>;
});
