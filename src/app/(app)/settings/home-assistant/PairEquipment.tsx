"use client";

import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight, Check, ChevronRight, Link2, X } from "lucide-react";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { useAction } from "@/features/settings/actionClient";
import { importHaDevices } from "@/server/actions/ha/import";
import { Button, Dialog, IconButton, Input, cn } from "@/ui";
import { ImportedSystem } from "./ImportedSystem";
import { confirmedRoom } from "./importBatch";
import type { ImportTarget } from "./importTargets";
import { rankPairDevices, type PairDevice } from "./pairing";
import type { BrowserDevice, BrowserEntity } from "./RegistryBrowser";

type Snapshot = {
  accountId: string;
  units: readonly ImportTarget[];
  devices: BrowserDevice[];
  entities: Record<string, BrowserEntity[]>;
};
type Pair = { unit: ImportTarget; option: PairDevice };
const touch = "min-h-11 sm:min-h-9";
const pageSize = 24;
const limit = 50;

function PickDevice({ unit, snapshot, pairs, select }: {
  unit: ImportTarget; snapshot: Snapshot; pairs: Pair[]; select: (option: PairDevice) => void;
}) {
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(pageSize);
  const search = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { search.current?.focus(); }, []);
  const options = useMemo(() => rankPairDevices(unit, snapshot.devices, snapshot.entities, query),
    [unit, snapshot, query]);
  const taken = new Map(pairs.map(({ unit, option }) => [option.device.deviceId, unit]));
  return <div className="space-y-2">
    <Input ref={search} type="search" aria-label="Find a Home Assistant device"
      placeholder="Device, area, model or reading…" value={query} onChange={event => {
        setQuery(event.target.value);
        setShown(pageSize);
      }} />
    <p className="text-xs leading-5 text-ink-2" role="status">{options.length
      ? `${options.length} ${options.length === 1 ? "device" : "devices"} · Matches by name, room or model first`
      : "No available devices match. Try a make, model or reading address."}</p>
    <ul className="divide-y divide-line">
      {options.slice(0, shown).map(option => {
        const { device, name, reference, reason, hint, differentRoom } = option;
        const assigned = taken.get(device.deviceId);
        const current = assigned?.value === unit.value;
        const unavailable = !!assigned && !current;
        return <li key={device.deviceId}>
          <button type="button" disabled={unavailable} aria-pressed={current}
            className="flex min-h-14 w-full items-center gap-2 rounded-md p-2 text-left text-sm hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-65"
            onClick={() => select(option)}>
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <strong className="font-semibold">{name}</strong>
              {reason && <span className="block text-xs font-medium text-accent-text">{reason}</span>}
              <span className={cn("block text-xs leading-5", differentRoom || option.anotherMatch || option.offline ? "text-due" : "text-ink-2")}>{hint}</span>
              {unavailable && <span className="block text-xs">Chosen for {assigned.label}</span>}
              {!hint.includes(reference) && <span className="sr-only">{reference}</span>}
            </span>
            {current ? <Check className="size-4 shrink-0 text-accent-text" aria-hidden="true" />
              : !unavailable && <ChevronRight className="size-4 shrink-0" aria-hidden="true" />}
          </button>
        </li>;
      })}
    </ul>
    {shown < options.length && <Button className={touch} onClick={() => setShown(shown + pageSize)}>Show more devices</Button>}
  </div>;
}

function choices(accountId: string, rows: Pair[], idempotencyKey: string) {
  return {
    accountId, idempotencyKey, category: "appliance", useMappedLocation: true,
    devices: rows.map(({ unit, option: { device } }) => ({
      guided: "pair", deviceId: device.deviceId, deviceKey: device.reviewKey, mappedLocationId: confirmedRoom(device),
      target: { assetId: unit.value, targetKey: unit.reviewKey }, entities: [],
    })),
  };
}

function PairList({ pairs, locked, edit, remove, saved }: {
  pairs: Pair[]; locked: boolean; edit: (unit: ImportTarget) => void; remove: (unit: ImportTarget) => void; saved: boolean;
}) {
  return <ul aria-label="Selected connections" className="divide-y divide-line rounded-lg border border-line bg-surface-2 px-2">
    {pairs.map(({ unit, option }) => <li key={unit.value} className="flex items-center gap-2 py-2 text-sm">
      <div className="grid min-w-0 flex-1 items-center gap-1 [overflow-wrap:anywhere] sm:grid-cols-[1fr_auto_1fr] sm:gap-3">
        <div>
          {saved ? <Link prefetch={false} href={`/equipment/${encodeURIComponent(unit.value)}?tab=connections`}
            className="font-semibold text-accent-text underline underline-offset-4">{unit.label}</Link>
            : <p className="font-semibold text-ink">{unit.label}</p>}
          {unit.hint && <p className="text-xs leading-5 text-ink-2">{unit.hint}</p>}
        </div>
        <ArrowRight className="hidden size-4 text-accent-text sm:block" aria-hidden="true" />
        <div>
          <p className="font-medium"><Link2 className="mr-1 inline size-4 text-accent-text sm:hidden" aria-hidden="true" />{option.name}</p>
          <p className={cn("text-xs leading-5", option.differentRoom || option.anotherMatch || option.offline ? "text-due" : "text-ink-2")}>{option.hint}</p>
        </div>
      </div>
      {saved ? <Check aria-hidden="true" className="size-4 shrink-0 text-ok" /> :
        <div className="flex flex-col items-center sm:flex-row">
          <Button className={touch} size="sm" variant="ghost" disabled={locked} onClick={() => edit(unit)}
            aria-label={`Change device for ${unit.label} ${unit.reference ?? ""}`}>Change</Button>
          <IconButton icon={<X />} disabled={locked} label={`Remove pairing for ${unit.label} ${unit.reference ?? ""}`}
            onClick={() => remove(unit)} />
        </div>}
    </li>)}
  </ul>;
}

function PairReview({ snapshot, current, opener, close }: {
  snapshot: Snapshot; current: Map<string, BrowserDevice>; opener: RefObject<HTMLElement | null>; close: () => void;
}) {
  const router = useRouter();
  const [pairs, setPairs] = useState<Pair[]>([]);
  const [unit, setUnit] = useState<ImportTarget>();
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(pageSize);
  const [review, setReview] = useState(false);
  const [submitted, setSubmitted] = useState<ReturnType<typeof choices>>();
  const summary = useRef<HTMLParagraphElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const save = useAction(importHaDevices, {
    showErrorToast: false,
    keepUnconfirmedOn: ["ha_link_account_changed", "unauthorized"],
    messages: {
      ha_import_changed: "A device or equipment record changed. No links saved. Check the highlighted pairs.",
      ha_link_account_changed: "Return to the account that selected these pairs.",
      ha_import_request_conflict: "The previous request was for different connections. Check Equipment.",
    },
    onError: (_, response) => { if (response?.error === "ha_import_changed") router.refresh(); },
  });
  const locked = save.pending || save.unconfirmed;
  const saved = !!save.data;
  const linked = new Set(pairs.map(pair => pair.unit.value));
  const terms = searchTerms(query);
  const remaining = snapshot.units.filter(row => !linked.has(row.value) && matchesSearchTerms(terms, [row.label, row.hint]));
  const count = pairs.length;
  const title = saved ? "Equipment connected" : unit ? "Choose a device" : review ? "Review connections" : "Connect existing equipment";
  const countLabel = `${count} ${count === 1 ? "connection" : "connections"}`;
  const differentRooms = pairs.filter(row => row.option.differentRoom).length;
  const targets = new Map(snapshot.units.map(row => [row.value, row]));
  const stale = (pair: Pair) => {
    const device = current.get(pair.option.device.deviceId);
    return !device?.canPair || device.reviewKey !== pair.option.device.reviewKey ||
      confirmedRoom(device) !== confirmedRoom(pair.option.device) || targets.get(pair.unit.value)?.reviewKey !== pair.unit.reviewKey;
  };
  const failed = !saved && !locked ? pairs.filter(stale) : [];
  useLayoutEffect(() => {
    if (!unit && (review || count || saved)) (search.current ?? summary.current)?.focus();
  }, [unit, review, count, saved]);

  function update(next: Pair[]) {
    if (locked || saved) return;
    if (save.error) save.reset();
    setSubmitted(undefined);
    setPairs(next);
    if (!next.length) setReview(false);
    setUnit(undefined);
  }
  function submit() {
    if (save.pending || saved || !count || failed.length) return;
    const input = submitted ?? choices(snapshot.accountId, pairs, save.idempotencyKey);
    setSubmitted(input);
    save.run(input);
  }
  function cancel() {
    if (save.pending) return;
    if (unit) { setUnit(undefined); return; }
    if (!saved && count && !window.confirm(save.unconfirmed
      ? "The links may already be saved. Leave without confirming?" : "Discard these selected connections?")) return;
    close();
    if (saved || save.error) router.refresh();
  }
  return <Dialog open size="lg" title={title} returnFocusRef={opener} onOpenChange={open => { if (!open) cancel(); }}
    description={unit ? <span className="block [overflow-wrap:anywhere]"><strong>{unit.label}</strong> · {unit.hint}</span>
      : saved ? "Open a unit to check its connections or group these units together."
      : review ? "Only the pairs below will be linked. Equipment names, categories and rooms stay the same."
      : "Choose the units that have a Home Assistant device. Leave everything else as it is."}
    footer={unit ? <Button className={touch} icon={<ArrowLeft aria-hidden="true" />} onClick={() => setUnit(undefined)}>
      Back to {review ? "review" : "equipment"}
    </Button> : saved ? <>
      {submitted && <ImportedSystem accountId={snapshot.accountId} current={current} filtering={false} onVisit={close}
        result={{ created: 0, linked: save.data?.linkedCount, skipped: [], remaining: [], confirmed: [{
          requestId: submitted.idempotencyKey,
          devices: pairs.map(({ option }) => ({ deviceId: option.device.deviceId, reference: option.reference })),
        }] }} />}
      <Button className={touch} variant="primary" onClick={cancel}>Done</Button>
    </> : <>
      {save.error && <p role="alert" className="w-full text-sm text-overdue">{save.error}</p>}
      {review && !locked && <Button className={touch} variant="ghost" onClick={() => setReview(false)}>Keep choosing</Button>}
      {!review && <Button className={touch} variant="ghost" onClick={cancel}>Cancel</Button>}
      <Button className={touch} variant="primary" disabled={!count || !!failed.length} loading={save.pending}
        onClick={() => review ? submit() : setReview(true)}>
        {save.unconfirmed ? "Confirm connections" : review ? `Connect ${count}` : count ? `Review ${countLabel}` : "Review connections"}
      </Button>
    </>}>
    {unit ? <PickDevice unit={unit} snapshot={snapshot} pairs={pairs} select={option => {
      const replacement = { unit, option };
      update(linked.has(unit.value)
        ? pairs.map(pair => pair.unit.value === unit.value ? replacement : pair)
        : [...pairs, replacement]);
    }} /> : <div className="space-y-3">
      <p tabIndex={-1} ref={summary} className="text-sm font-medium leading-5 focus-visible:outline-ring">
        {saved ? `${countLabel} saved` : count ? countLabel + (count === limit ? " · Limit reached" : " selected")
          : `${snapshot.units.length} ${snapshot.units.length === 1 ? "unit" : "units"} without a connection`}
      </p>
      {!!failed.length && <div role="alert" className="space-y-1 rounded-md border border-line p-2 text-sm text-overdue">
        <p>These pairs changed. Remove them to keep the others.</p>
        <ul className="list-inside list-disc [overflow-wrap:anywhere]">{failed.map(row =>
          <li key={row.unit.value}>{row.unit.label} · {row.option.reference}</li>)}</ul>
        <Button size="sm" className={touch} onClick={() => update(pairs.filter(pair => !stale(pair)))}>
          Leave out {failed.length}
        </Button>
      </div>}
      {review && !saved && differentRooms > 0 && <p className="text-sm text-due">
        {differentRooms === 1 ? "One pair has" : `${differentRooms} pairs have`} different rooms. Check the locations before connecting.
      </p>}
      {count > 0 && review && <PairList pairs={pairs} saved={saved} edit={setUnit} remove={unit => update(pairs.filter(pair => pair.unit !== unit))}
        locked={locked} />}
      {!review && count < limit && snapshot.units.some(row => !linked.has(row.value)) && <>
        {snapshot.units.length > 6 && <Input ref={search} type="search" aria-label="Find unlinked equipment" placeholder="Find equipment by name, room or model…"
          value={query} onChange={event => { setQuery(event.target.value); setShown(pageSize); }} />}
        {!remaining.length && <div role="status" className="text-sm">No more units match.
          <Button size="sm" className={touch} variant="ghost" onClick={() => setQuery("")}>Show remaining equipment</Button>
        </div>}
        <ul className="divide-y divide-line">
          {remaining.slice(0, shown).map(row => <li key={row.value}>
            <button type="button" className="flex min-h-14 w-full items-center gap-2 rounded-md p-2 text-left text-sm hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              onClick={() => setUnit(row)}>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <strong className="font-semibold">{row.label}</strong>
                {row.hint && <span className="block text-xs leading-5 text-ink-2">{row.hint}</span>}
              </span>
              <span className="text-sm font-medium text-accent-text">Find device</span>
              <ChevronRight className="size-4 shrink-0 text-accent-text" aria-hidden="true" />
            </button>
          </li>)}
        </ul>
        {remaining.length > shown && <Button className={touch} onClick={() => setShown(shown + pageSize)}>Show more equipment</Button>}
      </>}
    </div>}
  </Dialog>;
}

/** Start on the smaller side of the relationship. Keep the receipt and exact
 * selections mounted even if the last available pair disappears on refresh. */
export function PairEquipment({ accountId, assets, current, entities }: {
  accountId: string; assets: readonly ImportTarget[]; current: Map<string, BrowserDevice>; entities: Record<string, BrowserEntity[]>;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const units = useMemo(() => assets.filter(row => row.canPair), [assets]);
  const devices = useMemo(() => [...current.values()].filter(row => row.canPair), [current]);
  if (!open && (!units.length || !devices.length)) return null;
  return <>
    <button ref={trigger} type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}
      className="flex min-h-11 items-center gap-2 rounded-md border border-line px-3 py-2 text-left text-sm hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-ring">
      <Link2 aria-hidden="true" className="size-4 shrink-0 text-accent-text" />
      <span className="flex-1 font-medium text-accent-text">Connect existing equipment</span>
      <span className="text-xs text-ink-2">{units.length} unlinked</span>
      <ChevronRight className="size-4 shrink-0 text-ink-2" aria-hidden="true" />
    </button>
    {open && <PairReview snapshot={{ accountId, units, devices, entities }}
      current={current} opener={trigger} close={() => setOpen(false)} />}
  </>;
}
