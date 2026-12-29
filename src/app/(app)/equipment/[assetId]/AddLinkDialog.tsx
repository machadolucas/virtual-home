"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { HA_LINK_ROLES, type HaLinkRole } from "@/db/schema/assets";
import { HA_LINK_ROLE_HELP, HA_LINK_ROLE_LABEL } from "@/features/assets/labels";
import { defaultEquipmentEntityRole, isBatteryPercentage } from "@/features/assets/equipmentEntityRole";
import { useAction } from "@/features/settings/actionClient";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { linkHaEntity } from "@/server/actions/assets/haLinks";
import { connectEquipmentDevice } from "@/server/actions/assets/connectDevice";
import type { DeviceChoices } from "@/server/queries/ha/equipmentDevices";
import type { LinkableEntity } from "@/server/queries/ha/registry";
import { Button, Dialog, Field, Input, SegmentedControl, Textarea } from "@/ui";
import { focusRing } from "@/ui/cn";
import { DeviceResults, DeviceReview, type SelectedDevice } from "./DeviceLinkChoice";
import type { LinkRow } from "./LinksPanel";

type Mode = "devices" | "entities";
type Search = { mode: Mode; query: string; page: number };
type Destination = Pick<DeviceChoices, "equipment" | "location">;
type Results = DeviceChoices | (Destination & { entities: LinkableEntity[]; hasMore: boolean });
type DeviceOrigin = { deviceId: string; reviewKey: string; lookup: string };
type ReadingChoice = LinkableEntity & {
  destination: string;
  fromDevice?: DeviceOrigin;
  preview?: { selected: SelectedDevice; search: Search; includeBattery: boolean };
};
type LinkInput = { assetId: string; expectedAccountId: string; idempotencyKey: string } & (
  | { deviceId: string; reviewKey: string; includeBattery: boolean }
  | { registryId: string; fromDevice?: DeviceOrigin; role: HaLinkRole; notes: string; replaceDevicePrimaryId: string | undefined }
);
const accountChanged = "Sign back into the account that opened this equipment.";

function destinationName({ equipment, location }: Destination) {
  return location ? `${equipment} · ${location}` : equipment;
}

export function AddLinkDialog({ assetId, accountId, links, overview = false }: { assetId: string; accountId: string; links: readonly LinkRow[]; overview?: boolean }) {
  const router = useRouter();
  const active = useRecordActivity();
  const input = useRef<HTMLInputElement>(null);
  const nextControl = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState<Search>({ mode: "devices", query: "", page: 1 });
  const [reply, setReply] = useState<{ search: Search; data?: Results; error?: string } | null>(null);
  const [choice, setChoice] = useState<ReadingChoice | null>(null);
  const [device, setDevice] = useState<SelectedDevice | null>(null);
  const [includeBattery, setIncludeBattery] = useState(false);
  const deviceMode = search.mode === "devices";
  const selection = deviceMode ? device : choice;
  const previousChoice = useRef(selection);
  const [role, setRole] = useState<HaLinkRole>("status");
  const [replaceDevicePrimaryId, setReplaceDevicePrimaryId] = useState<string>();
  const [note, setNote] = useState<{ registryId: string; text: string } | null>(null);
  const notes = note && choice?.registryId === note.registryId ? note.text : "";
  const [confirming, setConfirming] = useState(false);
  const call = useAction<LinkInput, { linkId: string; batteryLinked?: boolean }>(async payload => {
    const result = "deviceId" in payload ? await connectEquipmentDevice(payload) : await linkHaEntity(payload);
    if (!result.ok && !["internal", "unauthorized", "ha_link_account_changed"].includes(result.error)) setConfirming(false);
    return result;
  }, {
    successTitle: "Linked to Home Assistant", showErrorToast: false,
    successDescription: result => result.batteryLinked ? "Battery level linked for low-battery checks." : undefined,
    messages: { ha_link_account_changed: accountChanged,
      ha_device_changed: "The device or its connections changed. Choose the device again to check the latest details.",
      ha_target_inactive: "This equipment is no longer in use.",
      ha_device_primary_changed: "The whole-device primary link changed. Choose Status / reading to keep it, or reopen Connections to review it.", ha_entity_unavailable: "This entity is no longer available. Choose another entity." },
    onSuccess: () => {
      setConfirming(false); setOpen(false); setChoice(null); setDevice(null); setNote(null); setRole("status");
      window.dispatchEvent(new Event("vh:notifications"));
      router.refresh();
    },
  });
  const uncertain = call.unconfirmed || confirming;
  const locked = call.pending || uncertain;
  const current = reply?.search === search ? reply : null;
  const results = current?.data;
  useLayoutEffect(() => {
    if (selection !== previousChoice.current && active && open) {
      (selection ? deviceMode ? preview.current : nextControl.current : input.current)?.focus();
    }
    previousChoice.current = selection;
  }, [selection, deviceMode, active, open]);
  useEffect(() => {
    if (!active || !open || selection) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      setReply({ search, error: "Home Assistant search timed out." });
    }, 10000);
    const debounce = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: search.query, page: String(search.page) });
        const response = await fetch(`/api/equipment/${encodeURIComponent(assetId)}/ha-${search.mode}?${params}`, {
          signal: controller.signal, cache: "no-store", headers: { "x-vh-account": accountId },
        });
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) { setReply({ search, error: accountChanged }); return; }
        if (response.status === 409) { setReply({ search, error: "This equipment changed. Reopen its record to check the latest details." }); return; }
        if (!response.ok) throw new Error("search failed");
        const data = await response.json() as Results;
        if (!controller.signal.aborted) setReply({ search, data });
      } catch {
        if (!controller.signal.aborted) setReply({ search, error: `Home Assistant ${search.mode} could not be loaded.` });
      } finally { clearTimeout(timeout); }
    }, search.query ? 160 : 0);
    return () => { controller.abort(); clearTimeout(debounce); clearTimeout(timeout); };
  }, [open, active, selection, search, assetId, accountId]);

  function show(trigger: HTMLButtonElement, mode: Mode) {
    if (call.pending) return;
    returnFocus.current = trigger;
    setOpen(true);
    if (uncertain) return;
    if (mode !== search.mode) call.reset();
    setSearch(value => mode === value.mode ? { ...value } : { mode, query: "", page: 1 });
  }
  function chooseReading(entity: ReadingChoice) {
    // Keep a draft across retries and renames of this reading only.
    if (note?.registryId !== entity.registryId) setNote(null);
    setChoice(entity);
    setReplaceDevicePrimaryId(undefined);
    setRole(defaultEquipmentEntityRole(entity, links));
  }

  function changeChoice() {
    if (deviceMode) setDevice(null);
    if (!deviceMode || choice?.preview) {
      setChoice(null);
      setRole("status");
    }
    setSearch(value => ({ ...value }));
    call.reset();
  }

  return <>
    <Button size="sm" aria-haspopup="dialog" icon={<Plus aria-hidden="true" />}
      onClick={event => show(event.currentTarget, overview ? search.mode : "devices")}>
      {overview ? "Link Home Assistant" : "Link a device"}
    </Button>
    {!overview && <Button size="sm" aria-haspopup="dialog" icon={<Plus aria-hidden="true" />}
      onClick={event => show(event.currentTarget, "entities")}>Link an entity</Button>}
    <Dialog open={open && active} returnFocusRef={returnFocus} onOpenChange={next => { if (!call.pending) setOpen(next); }}
    title={deviceMode ? "Link a Home Assistant device" : "Link a Home Assistant entity"} size="lg"
    onOpenAutoFocus={event => {
      event.preventDefault();
      (selection ? deviceMode ? preview.current : nextControl.current : input.current)?.focus();
    }}
    description={deviceMode ? "Connect the whole device to include its supported readings and controls." : "Choose a reading or control to show on this equipment."}
    footer={<>
      <Button variant="ghost" disabled={call.pending} onClick={() => setOpen(false)}>{uncertain ? "Close" : "Cancel"}</Button>
      <Button ref={nextControl} variant="primary" loading={call.pending} disabled={!selection}
        onClick={() => {
          if (!selection || call.pending) return;
          setConfirming(uncertain);
          const target = { assetId, expectedAccountId: accountId, idempotencyKey: call.idempotencyKey };
          if ("device" in selection) {
            call.run({ ...target, deviceId: selection.device.id, reviewKey: selection.device.reviewKey, includeBattery });
          } else call.run({ ...target, registryId: selection.registryId, fromDevice: selection.fromDevice, role, notes, replaceDevicePrimaryId });
        }}>{uncertain ? "Confirm link" : deviceMode ? "Link device" : "Link it"}</Button>
    </>}>
    {!selection ? <div className="space-y-3">
      <SegmentedControl<Mode> ariaLabel="What to link" fullWidth className="[&_button]:h-auto [&_button]:min-h-11 md:[&_button]:min-h-8"
        value={search.mode} onValueChange={mode => {
          setSearch({ mode, query: search.query, page: 1 });
          call.reset();
        }} items={[{ value: "devices", label: "Whole device" }, { value: "entities", label: "One reading or control" }]} />
      <Field label="Search Home Assistant" help={deviceMode ? "Search by device, room, model or reading." : "Search by name, room, device or entity ID."}>
        {({ id, describedBy }) => <Input ref={input} id={id} type="search" aria-describedby={describedBy} maxLength={160}
          value={search.query} onChange={event => setSearch({ ...search, query: event.target.value, page: 1 })} />}
      </Field>
      {!current ? <p role="status" className="text-sm text-ink-3">Loading {search.mode}…</p> : current.error ? <>
        <p role="alert" className="text-sm text-overdue">{current.error}</p>
        <Button size="sm" onClick={() => setSearch({ ...search })}>Retry search</Button>
      </> : results && <>
        {"devices" in results ? <DeviceResults result={results} onSelect={item => {
          setIncludeBattery(Boolean(item.device.battery));
          setDevice(item);
        }} /> : <>
        <p className="text-sm [overflow-wrap:anywhere]">Connecting to <strong className="text-ink">{destinationName(results)}</strong></p>
        {!results.entities.length && <p role="status" className="text-sm text-ink-2">{search.query
          ? "No matching entities. Try another name or room."
          : "No available entities on this page. Disabled, hidden and removed entries are left out."}</p>}
        <ul aria-label="Home Assistant entities" className="max-h-64 overflow-auto divide-y divide-line">
          {results.entities.map(entity => {
            const here = links.find(link => link.haEntityRegistryId === entity.registryId);
            const context = [entity.previousAddress && `Previously ${entity.previousAddress}`, entity.belongsToDevice ? "Same device" : null, entity.deviceName, entity.areaName,
              entity.state === null ? null : ["unknown", "unavailable"].includes(entity.state) ? "Reading unavailable"
                : [entity.state, entity.unitOfMeasurement].filter(Boolean).join(" "),
              here && `Linked here · ${here.linkState === "retired" ? "Retired" : HA_LINK_ROLE_LABEL[here.role]}`,
              entity.linkedAssetName && `Also linked to ${entity.linkedAssetName}`].filter(Boolean).join(" · ");
            return <li key={entity.registryId}><button type="button" disabled={Boolean(here)}
              className="flex min-h-11 w-full flex-col items-start gap-0.5 rounded px-2 py-2 text-left text-sm hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-ring disabled:text-ink-3"
              onClick={() => chooseReading({ ...entity, destination: destinationName(results) })}>
              <span className="font-medium [overflow-wrap:anywhere]">{entity.name}</span>
              <span className="text-xs text-ink-2 [overflow-wrap:anywhere]">{[entity.name !== entity.entityId && entity.entityId, context].filter(Boolean).join(" · ")}</span>
            </button></li>;
          })}
        </ul>
        </>}
        {(search.page > 1 || results.hasMore) && <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={search.page === 1} onClick={() => setSearch({ ...search, page: search.page - 1 })}>Previous {search.mode}</Button>
          <span className="text-sm">Page {search.page}</span>
          <Button size="sm" disabled={!results.hasMore} onClick={() => setSearch({ ...search, page: search.page + 1 })}>Next {search.mode}</Button>
        </div>}
      </>}
    </div> : "device" in selection ? <div ref={preview} tabIndex={-1} aria-label="Review this device" role="group">
      <DeviceReview selected={selection} includeBattery={includeBattery} setIncludeBattery={setIncludeBattery} locked={locked} changeChoice={changeChoice}
        onChooseOnly={match => {
          if (locked) return;
          const { id, reviewKey } = selection.device;
          const lookup = match.previousAddress ?? match.entityId;
          setSearch({ mode: "entities", query: lookup, page: 1 });
          setDevice(null);
          setIncludeBattery(false);
          call.reset();
          // A trip back to the same preview keeps any note and role for this
          // reading. They must never follow the user to a different reading.
          if (choice?.preview?.selected === selection && choice.registryId === match.registryId) {
            setChoice({ ...choice, preview: { selected: selection, search, includeBattery } });
            return;
          }
          chooseReading({ ...match, destination: destinationName(selection), fromDevice: { deviceId: id, reviewKey, lookup },
            preview: { selected: selection, search, includeBattery } });
        }} />
    </div> : <div className="space-y-3">
      <p className="text-sm [overflow-wrap:anywhere]"><strong>{selection.name}</strong>
        <span className="block text-xs text-ink-2">{[selection.name !== selection.entityId && selection.entityId, selection.previousAddress && `Previously ${selection.previousAddress}`, selection.deviceName, selection.areaName].filter(Boolean).join(" · ")}</span>
      </p>
      <p className="text-sm [overflow-wrap:anywhere]">Link to <strong className="text-ink">{selection.destination}</strong>
        {selection.linkedAssetName && <span className="block text-stale">Also linked to {selection.linkedAssetName}</span>}
        {selection.preview && selection.preview.selected.device.otherEquipment.length > 0 &&
          <span className="block text-stale">Device also linked to {selection.preview.selected.device.otherEquipment.join(", ")}</span>}
      </p>
      {selection.fromDevice && <p className="rounded-md bg-accent-soft p-3 text-sm [overflow-wrap:anywhere]">
        Only this {["light", "switch"].includes(selection.domain) ? "control" : "reading"} from {selection.deviceName} will be linked.
      </p>}
      <div className="flex flex-wrap gap-2">
        {selection.preview && <Button disabled={locked} size="sm" className="max-md:min-h-11" onClick={() => {
          const previous = selection.preview;
          if (!previous || locked) return;
          // After a failed review, keep the query but fetch fresh choices.
          if (call.error) {
            setChoice(null);
            setSearch({ ...previous.search });
          } else {
            setDevice(previous.selected);
            setIncludeBattery(previous.includeBattery);
            setSearch(previous.search);
          }
          call.reset();
        }}>{call.error ? "Back to device search" : "Back to device"}</Button>}
        <Button disabled={locked} size="sm" variant={selection.preview ? "ghost" : "secondary"}
          className="max-md:min-h-11" onClick={changeChoice}>Choose another entity</Button>
      </div>
      <details className="rounded border border-line p-3">
        <summary className="cursor-pointer text-sm font-medium">Role and note · {HA_LINK_ROLE_LABEL[role]}{notes.trim() && " · Note added"}</summary>
        <fieldset disabled={locked} className="mt-3 space-y-3">
          <Field label="What it is for" help={HA_LINK_ROLE_HELP[role]}>
            {({ id, describedBy }) => <select id={id} aria-describedby={describedBy} disabled={locked} value={role}
              className={`min-h-11 w-full rounded-sm border border-line-strong bg-surface-2 px-2.5 text-base text-ink md:min-h-9 md:text-sm ${focusRing}`}
              onChange={event => {
                const value = event.currentTarget.value as HaLinkRole;
                setRole(value);
                setReplaceDevicePrimaryId(value === "primary" ? links.find(link => link.role === "primary" && link.linkKind === "device")?.id : undefined);
              }}>
              {HA_LINK_ROLES.filter(value => value !== "battery_level" || isBatteryPercentage(selection)).map(value => <option key={value} value={value}
                disabled={(value === "primary" || value === "battery_level") &&
                  links.some(link => link.role === value && (value !== "primary" || link.linkKind === "entity"))}>
                {HA_LINK_ROLE_LABEL[value]}
              </option>)}
            </select>}
          </Field>
          <Field label="Note">{({ id }) => <Textarea id={id} rows={2} maxLength={500} value={notes}
            onChange={event => setNote({ registryId: selection.registryId, text: event.target.value })} />}</Field>
        </fieldset>
      </details>
    </div>}
    {call.error && <p role="alert" className="mt-3 text-sm text-overdue">{call.error}</p>}
  </Dialog></>;
}
