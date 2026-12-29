"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Route } from "next";
import Link from "next/link";
import { Activity, DoorOpen, Droplets, Lightbulb, MapPin, Radio, RefreshCw, Square, Thermometer, ToggleRight, Zap } from "lucide-react";
import { readingGroup, readingLabels, readingOrder, readingValue, stateLabel, type ReadingGroup } from "@/features/assets/readingSummary";
import { duplicateReferences } from "@/features/projects/routeReferences";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { readEquipmentReadings } from "@/server/actions/ha/equipmentReadings";
import type { EquipmentReadings, EquipmentReading, ReadingKind } from "@/server/queries/ha/equipmentReadings";
import type { ImportSystemReviewInput } from "@/server/queries/ha/importSystemReview";
import { Button, Input, Select, Sheet, cn } from "@/ui";

type Scope = { accountId: string; ids: string[] } | ImportSystemReviewInput;
type Unit = EquipmentReadings["units"][number];
type Owner = Unit & { reference?: string; house?: { href: string; kind: "equipment" | "room" } };
type PlaceLinks = Map<string, Owner["house"]>;
const icons = { light: Lightbulb, power: Zap, temperature: Thermometer, humidity: Droplets, switch: ToggleRight,
  occupancy: Radio, door: DoorOpen, window: Square };
const shortTime = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const touch = "min-h-11 md:min-h-9";
const step = 24;

function observation(row: EquipmentReading, at: number) {
  if (row.status === "pending") return "Waiting for a first reading";
  if (row.reportedAtMs === null) return "No report";
  const timestamp = row.status === "stale" ? row.updatedAtMs ?? row.reportedAtMs : row.reportedAtMs;
  const delta = Math.max(0, Math.floor((at - timestamp) / 60_000));
  const when = delta < 1 ? "just now" : delta < 60 ? delta + " min ago"
    : delta < 1440 ? Math.floor(delta / 60) + " h ago" : Math.floor(delta / 1440) + " d ago";
  return (row.status === "stale" ? "Last update · " : "Observed ") + when;
}

function PowerBar({ peak, watts, signed }: { peak: number; watts: number; signed: boolean }) {
  // For signed meters the vertical hairline is zero. Show direction without
  // guessing which of the owner's meters measure import, export or a subcircuit.
  const length = Math.abs(watts) / peak * (signed ? 50 : 100);
  return <div aria-hidden="true" className="relative my-1 h-1 rounded-full bg-surface-3">
    {signed && <div className="absolute -top-0.5 left-1/2 h-2 border-l border-ink-3" />}
    <div className="absolute h-full rounded-full bg-accent"
      style={{ left: (signed ? 50 : 0) - (watts < 0 ? length : 0) + "%", width: length + "%" }} />
  </div>;
}

function OwnerLinks({ unit, visit }: { unit: Owner; visit: () => void }) {
  return <div className="flex items-center gap-1">
    <Link href={`/equipment/${encodeURIComponent(unit.id)}?tab=connections`} prefetch={false} scroll={false} onNavigate={visit}
      className="flex min-h-11 min-w-0 flex-1 flex-col justify-center py-1 text-sm hover:underline [overflow-wrap:anywhere]">
      <span className="font-medium text-accent-text">{unit.name}{unit.reference && " · " + unit.reference}</span>
      {unit.room && <span className="text-xs text-ink-2">{unit.room}</span>}
    </Link>
    {unit.house && <Link href={unit.house.href as Route} prefetch={false} onNavigate={visit}
      aria-label={`${unit.house.kind === "room" ? "Show room" : "Locate equipment"} in House · ${unit.name}`}
      className="grid size-11 shrink-0 place-items-center rounded-lg text-accent-text hover:bg-surface-2">
      <MapPin aria-hidden="true" className="size-4" />
    </Link>}
  </div>;
}

function Rows({ group, owners, sampledAtMs, visit }: {
  group: ReadingGroup; owners: Map<string, Owner>; sampledAtMs: number; visit: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(false);
  const [shown, setShown] = useState(step);
  const terms = searchTerms(query);
  const { kind, binary, sorted, on, known } = group;
  const rows = sorted.flatMap(row => {
    if (active && (row.status !== "available" || row.value !== "on")) return [];
    const units = row.assetIds.flatMap(id => owners.has(id) ? [owners.get(id)!] : []);
    if (!units.some(unit => matchesSearchTerms(terms, [row.name, row.address, unit.name, unit.room, unit.reference ?? null]))) return [];
    return [{ row, units }];
  });
  const pending = sorted.filter(row => row.status === "pending").length;
  return <section aria-label={binary ? readingLabels[kind] : readingLabels[kind] + " readings"} className="space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium text-ink">{readingLabels[kind]} <span className="font-normal text-ink-2">{rows.length} of {sorted.length}</span></h3>
      {binary && (!!on || active) && <Button size="sm" className={touch} aria-pressed={active} variant={active ? "primary" : "secondary"}
        onClick={() => { setActive(!active); setShown(step); }}>{stateLabel(kind, true)} only · {on}</Button>}
    </div>
    {kind === "power" && <p className="text-xs leading-5 text-ink-2">{known > 0 && "Highest current value first. "}Meters can overlap. Values are shown individually.</p>}
    {known < sorted.length && <p className="text-xs leading-5 text-ink-2">{[
      pending && `${pending} waiting for a first reading`,
      sorted.length - known - pending && `${sorted.length - known - pending} unavailable or older`,
    ].filter(Boolean).join(" · ")}</p>}
    {(sorted.length > 6 || query) && <Input type="search" aria-label="Find a reading" placeholder="Room, equipment or reading…"
      value={query} onChange={event => { setQuery(event.target.value); setShown(step); }} />}
    {!rows.length && <p role="status">No readings match. Try another room or filter.</p>}
    <ul className="divide-y divide-line">
      {rows.slice(0, shown).map(({ row, units }) => <li key={row.address} className="py-2">
        <div className="flex items-start gap-2 sm:gap-4">
          <div className="min-w-0 flex-1">
            {units.length > 1 && <span className="text-xs text-ink-2">Shared reading</span>}
            {units.map(unit => <OwnerLinks key={unit.id} unit={unit} visit={visit} />)}
          </div>
          <div className="max-w-[43%] pt-1 text-right">
            <strong className={cn("vh-tnum rounded-md text-base font-semibold leading-6",
              row.status !== "available" ? "text-sm! text-ink-2" : row.value === "on" ? "bg-accent-soft px-2 py-1 text-accent-text" : "text-ink")}>
              {readingValue(row)}
            </strong>
            <p className="mt-1 text-xs leading-4 text-ink-2">{observation(row, sampledAtMs)}</p>
          </div>
        </div>
        {kind === "power" && row.status === "available" && typeof row.value === "number" && group.peak > 0 &&
          <PowerBar watts={row.value} peak={group.peak} signed={(group.low ?? 0) < 0} />}
        <p className="text-xs leading-5 text-ink-2 [overflow-wrap:anywhere]">
          {[row.name !== row.address && !units.some(unit => unit.name === row.name) && row.name, row.address].filter(Boolean).join(" · ")}
        </p>
      </li>)}
    </ul>
    {shown < rows.length && <Button size="sm" className={touch} fullWidth onClick={() => setShown(shown + step)}>
      Show {Math.min(step, rows.length - shown)} more readings
    </Button>}
  </section>;
}

function Overview({ data, locations, visit }: {
  data: EquipmentReadings; locations?: PlaceLinks; visit: () => void;
}) {
  const { groups, owners, others } = useMemo(() => {
    const references = duplicateReferences(data.units, unit => JSON.stringify([unit.name, unit.room]));
    const owners = new Map(data.units.map(unit => [unit.id, {
      ...unit, reference: references.get(unit.id), house: locations?.get(unit.id),
    }]));
    const used = new Set(data.readings.flatMap(row => row.assetIds));
    const others = [...owners.values()].filter(unit => !used.has(unit.id));
    const byKind = Map.groupBy(data.readings, row => row.kind);
    const groups = readingOrder.flatMap(kind => {
      const rows = byKind.get(kind);
      return rows ? [readingGroup(kind, rows)] : [];
    });
    return { groups, owners, others };
  }, [data, locations]);
  // A late meter reporting ahead of the visible type must not reset its search.
  const [picked, setPicked] = useState<ReadingKind | undefined>(groups[0]?.kind);
  const current = groups.find(group => group.kind === picked) ?? groups[0];
  if (current && current.kind !== picked) setPicked(current.kind);
  const cards = groups.slice(0, groups.length <= 4 ? 4 : 3);
  const rest = groups.slice(cards.length);
  const extra = rest.find(group => group === current);
  return <div className="space-y-4">
    {current ? <>
      <div role="group" aria-label="Reading types" className="grid grid-cols-2 gap-2">
        {cards.map(group => {
          const Icon = icons[group.kind];
          return <button key={group.kind} type="button" aria-pressed={group === current} onClick={() => setPicked(group.kind)}
            className="flex min-h-14 min-w-0 items-center gap-2 rounded-lg border border-line p-2 text-left text-ink hover:border-line-strong aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent-text">
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 leading-5">
              <span className="block text-xs">{readingLabels[group.kind]}</span>
              <span className="block text-sm font-semibold [overflow-wrap:anywhere]">{group.summary}</span>
            </span>
          </button>;
        })}
        {!!rest.length && <Select ariaLabel="More readings" placeholder="More readings" value={extra?.kind ?? ""}
          className="h-full! min-h-14" onValueChange={value => setPicked(value as ReadingKind)}
          options={rest.map(({ kind, summary }) => ({ value: kind, label: readingLabels[kind], hint: summary }))} />}
      </div>
      <Rows key={current.kind} sampledAtMs={data.sampledAtMs} group={current} owners={owners} visit={visit} />
    </> : <p>No supported readings yet. Open Connections to check the linked devices or add a reading.</p>}
    {!!others.length && <details className="border-t border-line">
      <summary className="cursor-pointer py-3 text-sm font-medium">{others.length} {others.length === 1 ? "unit" : "units"} without these readings</summary>
      <ul className="divide-y divide-line">{others.map(unit => <li key={unit.id}>
        <OwnerLinks unit={unit} visit={visit} />
      </li>)}</ul>
    </details>}
  </div>;
}

/** Opening and refreshing are read-only. Keep the requested scope stable across
 * underlying data refreshes, and never let a late response replace a newer snapshot. */
export function CheckReadings({ scope, locations, disabled, onVisit }: {
  scope: Scope; locations?: PlaceLinks; disabled?: boolean; onVisit?: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const ticket = useRef(0);
  const [active, setActive] = useState<{ scope: Scope; locations?: PlaceLinks }>();
  const [data, setData] = useState<EquipmentReadings>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [followUp, setFollowUp] = useState<Scope>();
  const load = useCallback(async (input: Scope, mode: "open" | "manual" | "follow-up" = "manual") => {
    const id = ++ticket.current;
    setFollowUp(undefined);
    setError("");
    setPending(true);
    try {
      const result = await readEquipmentReadings(input);
      if (id !== ticket.current) return;
      if (result.ok) {
        const snapshot = result.data;
        setData(snapshot);
        if (mode === "open" && !("ids" in input) && snapshot.connected && snapshot.awaitingReadings) setFollowUp(input);
      } else {
        setData(undefined);
        setError(result.error === "unauthorized" || result.error === "ha_link_account_changed"
          ? "Sign back into the account that opened this page."
          : result.error === "ha_import_unavailable" ? "These links changed or the import expired. Check readings from Equipment."
          : "Could not read the selected equipment. Refresh to try again.");
      }
    } catch {
      if (id === ticket.current) {
        if (mode !== "follow-up") setData(undefined);
        setError("Could not reach Virtual Home. Refresh to try again.");
      }
    } finally { if (id === ticket.current) setPending(false); }
  }, []);
  useEffect(() => {
    if (!followUp) return;
    const request = ticket.current;
    const timer = window.setTimeout(() => {
      if (request === ticket.current) void load(followUp, "follow-up");
    }, 6_000);
    return () => window.clearTimeout(timer);
  }, [followUp, load]);
  function close() {
    ++ticket.current;
    setFollowUp(undefined);
    setActive(undefined);
    setData(undefined);
    setPending(false);
  }
  const offline = data && (!data.connected || !data.workerAlive);
  const excluded = active && data
    ? ("ids" in active.scope ? active.scope.ids.length : active.scope.expectedCount) - data.units.length : 0;
  return <>
    <Button ref={trigger} disabled={disabled} aria-haspopup="dialog" size="sm" className={touch}
      icon={<Activity aria-hidden="true" />} onClick={() => {
        setActive({ scope, locations });
        void load(scope, "open");
      }}>Check readings</Button>
    {active && <Sheet open side="right" className="w-[min(36rem,100vw)]!" title="Equipment readings"
      description={"ids" in active.scope ? "Home Assistant · Shown equipment" : "Home Assistant · Just connected"}
      returnFocusRef={trigger} onOpenChange={open => { if (!open) close(); }}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm">
        <p role="status">{pending ? "Checking readings…" : data
          ? `${data.units.length} installed ${data.units.length === 1 ? "unit" : "units"} · ${shortTime.format(data.sampledAtMs)}`
          : "Readings unavailable"}</p>
        <Button size="sm" className={touch} loading={pending} icon={<RefreshCw aria-hidden="true" />}
          onClick={() => void load(active.scope)}>Refresh</Button>
      </div>
      {error && <p role="alert" className="text-overdue">{error}</p>}
      {followUp && <p className="mb-3 text-sm text-ink-2">Checking once more for new readings shortly.</p>}
      {excluded > 0 && <p className="mb-3 text-sm text-ink-2">
        {excluded} excluded. Readings are available for installed physical equipment.
      </p>}
      {offline && <p className="mb-3 rounded-lg bg-surface-2 p-2 text-sm text-ink">{data.workerAlive
        ? "Home Assistant disconnected." : "Background service unavailable."} Showing last known readings.</p>}
      {!!data?.units.length && <Overview data={data} locations={active.locations} visit={() => { close(); onVisit?.(); }} />}
    </Sheet>}
  </>;
}
