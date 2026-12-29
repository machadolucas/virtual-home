"use client";

import { ChevronRight } from "lucide-react";
import type { DeviceChoice, DeviceChoices } from "@/server/queries/ha/equipmentDevices";
import type { LinkableEntity } from "@/server/queries/ha/registry";
import { Button, Checkbox } from "@/ui";

function description(device: DeviceChoice) {
  return [device.area, [device.manufacturer, device.model].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
}

function countLabel(device: DeviceChoice) {
  const { readingCount, controlCount } = device;
  return [
    readingCount ? `${readingCount} ${readingCount === 1 ? "reading" : "readings"}` : "",
    controlCount ? `${controlCount} ${controlCount === 1 ? "control" : "controls"}` : "",
  ].filter(Boolean).join(" · ") || "No readings or controls available";
}

function value(state: string | null, unit: string | null) {
  if (!state || state === "unknown" || state === "unavailable") return "Unavailable";
  return [state, unit].filter(Boolean).join(" ");
}

export type SelectedDevice = { device: DeviceChoice; equipment: string; location: string | null };

function EquipmentName({ equipment, location }: Pick<SelectedDevice, "equipment" | "location">) {
  return <strong className="text-ink">{equipment}{location && ` · ${location}`}</strong>;
}

export function DeviceResults({ result, onSelect }: { result: DeviceChoices; onSelect: (selection: SelectedDevice) => void }) {
  const { devices, equipment, location } = result;
  return <>
    <p className="text-sm [overflow-wrap:anywhere]">Connecting to <EquipmentName equipment={equipment} location={location} /></p>
    {!devices.length && <p role="status">No devices found. Try another name or switch to one reading or control.</p>}
    <ul aria-label="Home Assistant devices" className="max-h-72 overflow-auto divide-y divide-line">
      {devices.map(device => <li key={device.id}>
        <button type="button" className="flex min-h-11 w-full items-center gap-2 rounded px-2 py-2 text-left hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          onClick={() => onSelect({ device, equipment, location })}>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-xs text-ink-2 [overflow-wrap:anywhere]">
            <span className="text-sm font-medium text-ink">{device.name}</span>
            {device.reasons.length > 0 && <span className="font-medium text-accent-text">{device.reasons.join(" · ")}</span>}
            <span>{[description(device), countLabel(device)].filter(Boolean).join(" · ")}</span>
            {device.matchedReading && !device.reasons[0]?.startsWith(device.matchedReading.entityId)
              ? <span className="text-ink-2">Matched reading · {device.matchedReading.name} · {device.matchedReading.entityId}</span>
              : !device.matchedReading && <span className="text-ink-3">{device.readings[0]?.address ?? device.id}</span>}
            {device.otherEquipment.length > 0 && <span className="text-stale">Also linked to {device.otherEquipment.join(", ")}</span>}
          </span>
          <ChevronRight className="size-4 shrink-0" aria-hidden="true" />
        </button>
      </li>)}
    </ul>
  </>;
}

export function DeviceReview({ selected, includeBattery, setIncludeBattery, locked, changeChoice, onChooseOnly }: {
  selected: SelectedDevice; includeBattery: boolean; setIncludeBattery: (checked: boolean) => void;
  locked: boolean; changeChoice: () => void; onChooseOnly: (entry: LinkableEntity) => void;
}) {
  const { device, equipment, location } = selected;
  const match = device.matchedReading;
  return <div className="space-y-3 [overflow-wrap:anywhere]">
    <div className="rounded-md border border-line bg-surface-2 p-3">
      <p className="font-medium text-ink">{device.name}</p>
      <p className="text-xs">{description(device)}</p>
      <p className="mt-2">Link to <EquipmentName equipment={equipment} location={location} />.
        {device.role === "status" && " The current primary connection stays in place."}</p>
      {device.otherEquipment.length > 0 && <p className="mt-1 text-stale">
        This device will be shared with {device.otherEquipment.join(", ")}.
      </p>}
    </div>
    <section aria-label="Device preview">
      <p className="font-medium text-ink">{countLabel(device)}</p>
      <ul className="mt-1 divide-y divide-line">
        {device.readings.map(reading => {
          const matched = match?.entityId === reading.address;
          const entry = matched ? match : reading.single && {
            ...reading.single, name: reading.name, entityId: reading.address, state: reading.state,
            unitOfMeasurement: reading.unit, deviceName: device.name, areaName: device.area, linkedAssetName: null,
          };
          const kind = entry && ["light", "switch"].includes(entry.domain) ? "control" : "reading";
          return <li key={reading.address} className={matched
            ? "flex flex-wrap items-center gap-2 rounded-md bg-accent-soft p-3"
            : "flex items-center gap-2 py-1"}>
            <span className={matched ? "min-w-0 flex-[1_1_10rem]" : "min-w-0 flex-1"}>
              {reading.address !== reading.name && <span className="block">{reading.name}</span>}
              <span className="text-xs text-ink-2">{matched && "Matched reading · "}{reading.address}</span>
              {matched && match?.previousAddress && <span className="block text-xs">Previously {match.previousAddress}</span>}
            </span>
            <span className="vh-tnum max-w-24 text-right">{value(reading.state, reading.unit)}</span>
            {entry && <Button size="sm" variant={matched ? "secondary" : "ghost"} disabled={locked}
              className={matched ? "max-md:min-h-11 max-sm:w-full" : "shrink-0 text-accent-text max-md:min-h-11"}
              aria-label={matched ? undefined : `Only this ${kind} · ${reading.address}`}
              onClick={() => onChooseOnly(entry)}>{matched ? `Choose only this ${kind}` : "Only this"}</Button>}
          </li>;
        })}
      </ul>
      {device.readingCount > device.readings.length && <p className="text-xs text-ink-3">Showing a sample of the available readings.</p>}
    </section>
    {device.battery && <Checkbox label="Use this battery for low-battery checks"
      hint={[device.battery.name, device.battery.address, value(device.battery.state, "%")].filter((part, i, all) => all.indexOf(part) === i).join(" · ")}
      checked={includeBattery} disabled={locked} onCheckedChange={next => setIncludeBattery(next === true)} />}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button size="sm" disabled={locked} onClick={changeChoice}>Choose another device</Button>
      <details className="text-xs"><summary className="cursor-pointer py-2">Device ID</summary><code>{device.id}</code></details>
    </div>
  </div>;
}
