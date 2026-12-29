"use client";

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Lightbulb, Power, RefreshCw, SlidersHorizontal, Thermometer, Palette } from "lucide-react";
import type { EquipmentHaControlsResponse, HaControlEntity, HaControlCommand } from "@/domain/haControl";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { Button, Switch } from "@/ui";

import { readableEntityName } from "@/domain/haReadings";
import type { LinkedReading } from "@/server/queries/ha/equipmentDevices";
import { checkEquipmentCommand, controlHeaders, request, sendEquipmentCommand, UnconfirmedCommand } from "./equipmentControlClient";

type Command = HaControlCommand;
type EquipmentResponse = EquipmentHaControlsResponse & { readings?: LinkedReading[] };

function Readings({ rows }: { rows: LinkedReading[] }) {
  const names = new Set<string>();
  const repeated = new Set<string>();
  for (const row of rows) {
    const name = readableEntityName(row.name, row.address);
    if (names.has(name)) repeated.add(name);
    names.add(name);
  }
  function reading(row: LinkedReading) {
    const name = readableEntityName(row.name, row.address);
    const unavailable = !row.state || row.state === "unknown" || row.state === "unavailable";
    return <div key={row.registryId} className="flex items-start justify-between gap-3 py-1 text-sm [overflow-wrap:anywhere]">
      <dt className="min-w-0" title={row.address}>{name}
        {repeated.has(name) && <span className="block text-xs text-ink-3">{row.address}</span>}
      </dt>
      <dd className={`vh-tnum max-w-40 text-right ${unavailable ? "text-ink-3" : "font-medium"}`}>
        {row.state === null ? "No reading yet" : unavailable ? "Unavailable" : [row.state, row.unit].filter(Boolean).join(" ")}
      </dd>
    </div>;
  }
  return <section aria-label="Device readings">
    <dl className="divide-y divide-line">{rows.slice(0, 3).map(reading)}</dl>
    {rows.length > 3 && <details>
      <summary className="cursor-pointer py-2 text-sm text-accent-text">Show {rows.length - 3} more {rows.length === 4 ? "reading" : "readings"}</summary>
      <dl className="max-h-60 divide-y divide-line overflow-y-auto">{rows.slice(3).map(reading)}</dl>
    </details>}
  </section>;
}

/** Same controls in the equipment page and viewer. State is observed from HA, never guessed on send. */
export function EquipmentHaControls({ assetId, readingsAccount, accountId = readingsAccount, children }: {
  assetId: string;
  readingsAccount?: string;
  accountId?: string | null;
  children?: (displayed: ReadonlySet<string>, controls: ReactNode) => ReactNode;
}) {
  const active = useRecordActivity();
  const [data, setData] = useState<EquipmentResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const reading = useRef<AbortController | null>(null);
  const base = `/api/equipment/${encodeURIComponent(assetId)}/controls`;
  const refresh = useCallback(async (background = false) => {
    if (!mounted.current) return;
    if (background && reading.current) return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    try {
      const value = await request<EquipmentResponse>(base, { signal: controller.signal,
        headers: { ...controlHeaders(accountId), ...(readingsAccount ? { "x-vh-equipment-readings": readingsAccount } : {}) } });
      if (!controller.signal.aborted) { setData(value); setError(null); }
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not load controls.");
    } finally {
      if (reading.current === controller) reading.current = null;
    }
  }, [base, accountId, readingsAccount]);

  useEffect(() => {
    if (!active) return;
    mounted.current = true;
    const start = setTimeout(() => void refresh(true), 0);
    const timer = setInterval(() => { if (document.visibilityState === "visible") void refresh(true); }, 5_000);
    return () => { mounted.current = false; reading.current?.abort(); reading.current = null; clearTimeout(start); clearInterval(timer); };
  }, [active, refresh]);

  const readings = data?.readings ?? [];
  // Connection details should never repeat a cached value beside the refreshing one.
  const displayed = new Set([...(data?.entities ?? []), ...readings].map(row => row.registryId));
  const hideControls = data?.entities.length === 0 && !readings.length && !error;
  const controls = !hideControls && (
    <section aria-label="Home Assistant controls" className="flex flex-col gap-2 rounded-md border border-line p-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-medium"><SlidersHorizontal className="size-4" aria-hidden="true" />{readings.length ? data?.entities.length ? "Readings and controls" : "Device readings" : "Device controls"}</h3>
        <Button size="sm" variant="ghost" icon={<RefreshCw aria-hidden="true" />} aria-label={readings.length ? "Refresh readings and controls" : "Refresh device controls"} title="Refresh" onClick={() => void refresh()} />
      </div>
      {!data && !error && <p role="status" className="text-xs text-ink-3">Loading controls…</p>}
      {error && <p role="alert" className="text-xs text-overdue">{error}</p>}
      {data && !data.connected && <p className="text-xs text-ink-3">Home Assistant is disconnected.{readings.length > 0 && " Showing last known readings."}</p>}
      {readings.length > 0 && !error && <Readings rows={readings} />}
      {data?.entities.map((entity) => <EntityControls key={`${accountId}:${assetId}:${entity.registryId}`} accountId={accountId} entity={entity} base={base} connected={data.connected && !error} refresh={refresh} />)}
    </section>
  );
  return children ? children(displayed, controls) : controls;
}

function EntityControls({ entity, base, connected, refresh, accountId }: {
  accountId?: string | null;
  entity: HaControlEntity; base: string; connected: boolean; refresh(): Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [brightness, setBrightness] = useState<number | null>(null);
  const [temperature, setTemperature] = useState<number | null>(null);
  const [color, setColor] = useState<string | null>(null);
  const [colorMode, setColorMode] = useState<"white" | "color">("white");
  const [unconfirmed, setUnconfirmed] = useState<{ receipt: UnconfirmedCommand; appliedDraft: boolean } | null>(null);
  const sending = useRef<AbortController | null>(null);
  useEffect(() => () => { sending.current?.abort(); }, []);
  const disabled = !connected || !entity.available || pending || !!unconfirmed;
  const caps = entity.capabilities;
  const currentBrightness = Math.round((entity.brightness ?? 255) / 255 * 100);
  const currentTemperature = entity.colorTempKelvin ?? caps.minKelvin ?? 2700;
  const currentColor = `#${(entity.rgbColor ?? [255, 255, 255]).map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
  const dirty = brightness !== null || (temperature !== null && (!caps.color || colorMode === "white")) || (color !== null && (!caps.colorTemperature || colorMode === "color"));

  const run = async (command?: Command, appliedDraft = false) => {
    if (sending.current || (command ? disabled : !unconfirmed)) return;
    const controller = new AbortController();
    sending.current = controller;
    const alive = () => !controller.signal.aborted;
    const options = {
      accountId, signal: controller.signal,
      onQueued: () => setMessage("Command queued. Waiting for Home Assistant…"),
      onChecking: () => setMessage("Checking the original command…"),
    };
    setPending(true); setError(null);
    setMessage(command ? "Sending to Home Assistant…" : "Checking the original command…");
    try {
      if (command) await sendEquipmentCommand(base, entity.registryId, command, alive, options);
      else if (unconfirmed) await checkEquipmentCommand(base, entity.registryId, unconfirmed.receipt.requestId, alive, options);
      if (!alive()) return;
      if (appliedDraft) {
        setBrightness(null); setTemperature(null); setColor(null);
      }
      setUnconfirmed(null);
      setMessage("Sent to Home Assistant. Reported state updates when received from the device.");
      await refresh();
    } catch (err) {
      if (alive()) {
        setUnconfirmed(err instanceof UnconfirmedCommand ? { receipt: err, appliedDraft } : null);
        setError(err instanceof Error ? err.message : "Could not send command.");
        setMessage(null);
      }
    } finally {
      sending.current = null;
      if (alive()) setPending(false);
    }
  };

  const apply = () => {
    const command: Command = { type: "turn_on" };
    if (brightness !== null && caps.brightness) command.brightness = Math.round(brightness / 100 * 255);
    if (temperature !== null && caps.colorTemperature && (!caps.color || colorMode === "white")) command.colorTempKelvin = temperature;
    if (color !== null && caps.color && (!caps.colorTemperature || colorMode === "color")) command.rgbColor = [1, 3, 5].map((offset) => parseInt(color.slice(offset, offset + 2), 16)) as [number, number, number];
    void run(command, true);
  };

  return (
    <fieldset className="min-w-0 space-y-2 border-t border-line pt-2" aria-label={`${entity.name} controls`}>
      <legend className="sr-only">{entity.name}</legend>
      <Switch disabled={disabled} checked={entity.state === "on"} onCheckedChange={(on) => void run({ type: on ? "turn_on" : "turn_off" })} controlPosition="start" label={<span className="inline-flex items-center gap-1.5">{entity.entityId.startsWith("light.") ? <Lightbulb className="size-4" aria-hidden="true" /> : <Power className="size-4" aria-hidden="true" />}{entity.name}</span>} />
      <p className="text-xs text-ink-3">{entity.available ? `Reported state: ${entity.state}` : "Unavailable in Home Assistant"}</p>
      {caps.brightness && <label className="block text-xs"><span className="flex items-center gap-1"><SlidersHorizontal className="size-3.5" aria-hidden="true" />Brightness · {brightness ?? currentBrightness}%</span><input aria-label={`${entity.name} brightness`} disabled={disabled} type="range" min="1" max="100" value={brightness ?? Math.max(1, currentBrightness)} onChange={(e) => setBrightness(Number(e.target.value))} className="my-1 min-h-8 w-full accent-accent" /></label>}
      {caps.colorTemperature && caps.color && <div className="flex gap-1" role="group" aria-label={`${entity.name} color mode`}>
        <Button size="sm" disabled={disabled} aria-pressed={colorMode === "white"} icon={<Thermometer aria-hidden="true" />} onClick={() => setColorMode("white")}>White</Button>
        <Button size="sm" disabled={disabled} aria-pressed={colorMode === "color"} icon={<Palette aria-hidden="true" />} onClick={() => setColorMode("color")}>Color</Button>
      </div>}
      {caps.colorTemperature && (!caps.color || colorMode === "white") && caps.minKelvin !== null && caps.maxKelvin !== null && <label className="block text-xs"><span className="flex items-center gap-1"><Thermometer className="size-3.5" aria-hidden="true" />White temperature · {temperature ?? currentTemperature} K</span><input aria-label={`${entity.name} white temperature`} disabled={disabled} type="range" min={caps.minKelvin} max={caps.maxKelvin} step="1" value={temperature ?? currentTemperature} onChange={(e) => setTemperature(Number(e.target.value))} className="my-1 min-h-8 w-full accent-accent" /></label>}
      {caps.color && (!caps.colorTemperature || colorMode === "color") && <label className="flex items-center gap-2 text-xs"><Palette className="size-3.5" aria-hidden="true" />Color<input aria-label={`${entity.name} color`} type="color" disabled={disabled} value={color ?? currentColor} onChange={(e) => setColor(e.target.value)} className="h-9 w-14 rounded border border-line bg-surface" /></label>}
      {(caps.brightness || caps.colorTemperature || caps.color) && <Button size="sm" disabled={disabled || !dirty} loading={pending} icon={<Power aria-hidden="true" />} onClick={apply}>Apply and turn on</Button>}
      {message && <p role="status" className="text-xs text-ink-3">{message}</p>}
      {error && <p role="alert" className="text-xs text-overdue">{error}</p>}
      {unconfirmed && !pending && <div className="flex flex-wrap gap-2">
        {!unconfirmed.receipt.terminal && <Button size="sm" onClick={() => void run(undefined, unconfirmed.appliedDraft)}>
          Check status
        </Button>}
        <Button size="sm" variant="ghost" onClick={() => {
          setUnconfirmed(null); setError(null); setMessage("Previous result unknown. Controls available again.");
          void refresh();
        }}>I checked the device</Button>
      </div>}
    </fieldset>
  );
}
