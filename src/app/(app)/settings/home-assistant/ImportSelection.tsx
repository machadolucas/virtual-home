"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, ChevronRight, X } from "lucide-react";
import { ASSET_CATEGORIES, type AssetCategory } from "@/db/schema";
import { CATEGORY_LABEL, HA_LINK_ROLE_LABEL } from "@/features/assets/labels";
import { IgnoreButton } from "@/features/ha/ReviewControls";
import { importHaDevices } from "@/server/actions/ha/import";
import { ImportedSystem } from "./ImportedSystem";
import { Button, IconButton, Sheet } from "@/ui";
import type { BrowserDevice, BrowserEntity } from "./RegistryBrowser";
import {
  confirmedRoom, deviceTitle, deviceReference, duplicateNames, importChunks, needsReview, saveChunks, suggestedCategory,
  type ImportProgress, type PickedDevice,
} from "./importBatch";

const errors: Record<string, string> = {
  unauthorized: "Sign in again before importing.",
  invalid_request: "Check the selected devices and readings before trying again.",
  ha_link_account_changed: "The signed-in account changed. Return to the original account to import.",
  ha_import_request_conflict: "This request was already used for different choices. Check Equipment before starting again.",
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

export function ImportSelection({
  accountId, selected, current, entities, busy, filtering, onBusy, onChange, onUnconfirmed,
}: {
  accountId: string;
  selected: Map<string, PickedDevice>;
  current: Map<string, BrowserDevice>;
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
  const result = last?.picks === selected ? last.outcome : null;
  const [done, setDone] = useState(0);
  const running = useRef(false);
  const returnTo = useRef<HTMLButtonElement>(null);
  const picks = [...selected.values()];
  const uncertain = result?.uncertain;
  const needsReference = duplicateNames(picks.map(row => row.device));
  const changed = picks.filter(row => needsReview(row, current.get(row.device.deviceId)));
  const undecided = picks.filter(row => row.device.possible && !row.matchChoice);
  const outside = picks.filter(row => !current.has(row.device.deviceId)).length;
  const locked = busy || !!uncertain;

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
    if (running.current || busy || (!uncertain && (changed.length || undecided.length))) return;
    running.current = true;
    onBusy(true);
    setDone(0);
    try {
      const chunks = uncertain ?? importChunks(accountId, picks,
        globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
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
    <div className="sticky bottom-1 z-10 flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-line-strong bg-surface px-3 py-2 shadow-pop">
      {noPicks && result ? <>
        <Summary result={result} />
        <ImportedSystem accountId={accountId} result={result} current={current} filtering={filtering} />
        <IconButton ref={returnTo} label="Dismiss import summary" icon={<X />} onClick={() => setLast(null)} />
      </> : <>
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-semibold">{busy ? `Importing ${done}…` : uncertain ? "Check import" : `${picks.length} selected`}</p>
          {outside > 0 && <p className="text-xs text-ink-2">{outside} outside this view</p>}
        </div>
        {!uncertain && <Button variant="ghost" size="sm" disabled={busy} onClick={() => edit(new Map())}>Clear</Button>}
        <Button variant="primary" ref={returnTo} disabled={busy || filtering} onClick={() => setOpen(true)} iconTrailing={<ChevronRight aria-hidden="true" />}>
          Review {picks.length}
        </Button>
      </>}
    </div>
    <Sheet side="right" title="Review equipment" open={open} returnFocusRef={returnTo}
      description="Only confirmed rooms are filled in. Check possible matches before adding new equipment."
      onOpenChange={setOpen}
      footer={<>
        {busy && <p role="status" className="mr-auto text-sm">Checked {done} devices</p>}
        {!busy && !noPicks && result && <div className="basis-full"><Summary result={result} /></div>}
        {!busy && result?.failure && <p role="alert" className="basis-full text-sm text-overdue">
          {uncertain && "No confirmation came back. Retry the same batch to check what was saved before continuing. "}
          {errors[result.failure] ?? (!uncertain && "Import stopped. Review the remaining devices and retry.")}
        </p>}
        {!busy && !uncertain && changed.length > 0 && <p role="alert" className="basis-full text-sm text-overdue">
          Check the changed devices or remove them before importing.
        </p>}
        {!busy && !uncertain && !changed.length && undecided.length > 0 &&
          <p role="status" className="basis-full text-sm text-due">Choose whether to use existing equipment for {undecided.length === 1 ? deviceTitle(undecided[0]!.device) : `${undecided.length} devices`}.</p>}
        {uncertain
          ? <Button variant="ghost" disabled={busy} onClick={() => edit(new Map())}>Stop and clear</Button>
          : <Button variant="secondary" disabled={busy} onClick={() => setOpen(false)}>Keep choosing</Button>}
        <Button variant="primary" disabled={busy || (!uncertain && (changed.length > 0 || undecided.length > 0))} onClick={() => void save()} loading={busy}>
          {uncertain ? "Confirm import" : `Import ${picks.length}`}
        </Button>
      </>}>
      {outside > 0 && <div className="mb-3 flex flex-wrap items-center justify-between gap-1 rounded-md bg-surface-2 p-2">
        <p>{outside} outside this view</p>
        {!locked && <Button size="sm" variant="secondary"
          onClick={() => edit(new Map([...selected].filter(([id]) => current.has(id))))}>Remove hidden</Button>}
      </div>}
      {picks.length > 1 && <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-ink">Set all categories</span>
        <Category label="Category for all devices" disabled={locked} value=""
          onChange={category => edit(new Map(picks.map(row => [row.device.deviceId, { ...row, category }])))}/>
      </div>}
      <ul className="divide-y divide-line">
        {picks.map(row => {
          const { device } = row;
          const id = device.deviceId;
          const latest = current.get(id);
          const title = deviceTitle(device);
          const room = confirmedRoom(device) ? device.suggestedLocationName : null;
          const stale = needsReview(row, latest);
          return <li key={id} className="space-y-2 py-4 [overflow-wrap:anywhere]">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="font-semibold text-ink">{title}</h3>
                <p className="text-xs">{[device.areaName, device.manufacturer, device.model].filter(Boolean).join(" · ")}</p>
                {needsReference(device) && <p className="font-mono text-xs">{row.reference}</p>}
                {!latest && <p className="text-xs text-due">Outside this view</p>}
              </div>
              <IconButton icon={<X />} label={`Remove ${title} from selection`} disabled={locked} onClick={() => changeOne(id)} />
            </div>
            {device.possible && !stale && <div role="group" aria-label={`Possible match for ${title}`}
              className="space-y-2 rounded-md bg-accent-soft p-3 text-sm">
              <p><strong>{device.possible.name}</strong> has the same make and model in {device.possible.room}.</p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={locked} aria-pressed={row.matchChoice === "existing"}
                  variant={row.matchChoice === "existing" ? "primary" : "secondary"}
                  onClick={() => changeOne(id, { ...row, matchChoice: "existing" })}>Link existing</Button>
                <Button size="sm" disabled={locked} aria-pressed={row.matchChoice === "separate"}
                  variant={row.matchChoice === "separate" ? "primary" : "secondary"}
                  onClick={() => changeOne(id, { ...row, matchChoice: "separate" })}>Create separate</Button>
              </div>
            </div>}
            {row.matchChoice !== "existing" && <div className="flex flex-wrap items-center justify-between gap-2">
              <p>{device.entryType === "service" ? "Software" : room ?? "No room assigned"}</p>
              <Category label={`Category for ${title}`} value={row.category} disabled={locked || stale}
                onChange={category => changeOne(id, { ...row, category })} />
            </div>}
            <p className="flex items-center gap-1 text-xs"><Check className="size-4 shrink-0 text-accent-text" aria-hidden="true" />
              {row.readings.length ? "Whole device and selected connections" : "Whole device only"}</p>
            {row.readings.map(reading => <div key={reading.registryId} className="flex items-center justify-between gap-2 rounded-md bg-surface-2 px-2">
              <p className="min-w-0 text-xs">{HA_LINK_ROLE_LABEL[reading.role]} · {reading.address}</p>
              <IconButton size="sm" disabled={locked} icon={<X />} label={`Remove ${reading.address}`}
                onClick={() => changeOne(id, { ...row, readings: row.readings.filter(other => other !== reading) })} />
            </div>)}
            {stale && !uncertain && <div className="space-y-1 text-sm text-overdue">
              <p>This device changed in Home Assistant.</p>
              {latest && !latest.linkedAssetId && !latest.ignored && needsReview({ ...row, changed: false }, latest)
                ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => changeOne(id, {
                    device: latest, reference: deviceReference(latest, entities[id] ?? []), category: suggestedCategory(latest, entities[id] ?? []), readings: [],
                  })}>Load current device and reset readings</Button>
                : <p>Remove it here and check the device list.</p>}
            </div>}
          </li>;
        })}
      </ul>
      {!uncertain && <div className="border-t border-line pt-3">
        <IgnoreButton disabled={busy || changed.length > 0} accountId={accountId} targets={picks.map(row => ({ kind: "device", registryId: row.device.deviceId }))}
          label={`Ignore selected (${picks.length})`} onBusyChange={onBusy} onDone={() => edit(new Map())} />
      </div>}
    </Sheet>
  </>;
}
