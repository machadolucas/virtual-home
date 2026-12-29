import { useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight, Box, CalendarPlus, Check, ChevronDown, Droplets, Fan, Flame, Layers,
  Lightbulb, Network, Plus, Radio, Route, ToggleRight, Undo2, Waves, Zap,
} from "lucide-react";
import { houseSetupGroups, HOUSE_SETUP_ROUTE_LIMIT, type HouseSetupGroup } from "@/features/assets/houseSetup";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { systemNameKey } from "@/features/assets/systemName";
import { MEDIUM_LABELS } from "@/features/projects/infraMedium";
import { useAction } from "@/features/settings/actionClient";
import { SYMBOL_LABEL } from "@/house/model/placementSymbols";
import { saveHouseSetup } from "@/server/actions/assets/houseSetup";
import type { HouseGroupCandidate } from "@/server/queries/assets/houseGroups";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import type { SystemRow } from "@/server/queries/assets/systems";
import { Button, Dialog, Field, Input, SegmentedControl, buttonClasses, cn, focusRing } from "@/ui";
import { SystemPicker } from "./SystemPicker";
import { routeDetails } from "./SystemRoutes";
import { SystemSaveGuard, systemSessionMessages } from "./SystemSaveGuard";

type Key = HouseSetupGroup["key"];
type Draft = { accountId: string; groups: HouseSetupGroup[]; activeNames: Set<string> };
type Picks = {
  planned: boolean;
  skipped: ReadonlySet<Key>;
  equipment: ReadonlySet<string>;
  routes: ReadonlySet<string>;
};
const icons = {
  lights: Lightbulb, controls: ToggleRight, sensors: Radio, network: Network, heat: Flame,
  ventilation: Fan, water: Droplets, wastewater: Waves, electrical: Zap,
};
const touch = "min-h-11 sm:min-h-9";

function quantity(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function composition(units: number, routes: number) {
  return [units && quantity(units, "unit"), routes && quantity(routes, "route")].filter(Boolean).join(" · ");
}

function initialPicks(groups: HouseSetupGroup[]): Picks {
  // Planned choices stay parked until explicitly enabled. Record IDs and route IDs
  // are separate namespaces, even when their strings happen to match.
  return {
    planned: false, skipped: new Set(),
    equipment: new Set(groups.flatMap(group => group.equipment.map(row => row.id))),
    routes: new Set(groups.flatMap(group => group.routes.map(row => row.id))),
  };
}

function reviewGroup(group: HouseSetupGroup, picks: Picks, name: string) {
  const equipment = group.equipment.filter(row => picks.planned || row.status === "installed");
  const routes = group.routes.filter(row => picks.planned || row.lifecycle === "installed");
  const units = equipment.filter(row => picks.equipment.has(row.id));
  const runs = routes.filter(row => picks.routes.has(row.id));
  const skipped = picks.skipped.has(group.key);
  const checked = !skipped && units.length + runs.length > 0;
  return { group, name, equipment, routes, units, runs, skipped, checked };
}

type Review = ReturnType<typeof reviewGroup>;

function submission(draft: Draft, selected: Review[], idempotencyKey: string) {
  return {
    expectedAccountId: draft.accountId, idempotencyKey,
    groups: selected.map(({ group, name, units, runs }) => ({
      key: group.key, name: name.trim(),
      equipment: units.map(({ id, reviewHash }) => ({ assetId: id, reviewHash })),
      routes: runs.map(({ id, modelRevisionId, updatedAtMs, medium, lifecycle }) =>
        ({ id, modelRevisionId, updatedAtMs, medium, lifecycle })),
    })),
  };
}

function GroupEditor({ review, error, onName, onChange }: {
  review: Review;
  error?: string;
  onName: (name: string) => void;
  onChange: (source: "equipment" | "routes", ids: string[]) => void;
}) {
  const { group, name, equipment, routes, units, runs } = review;
  const [tab, setTab] = useState<"equipment" | "routes">("equipment");
  const both = equipment.length > 0 && routes.length > 0;
  const showEquipment = both ? tab === "equipment" : equipment.length > 0;
  return (
    <div className="space-y-3 pb-3 sm:pl-8">
      <Field label={`Name for ${group.name}`} error={error}>
        {({ id, describedBy, invalid }) => <Input id={id} aria-describedby={describedBy} aria-invalid={invalid}
          inputSize="lg" className="md:h-9 md:text-sm" maxLength={200} value={name}
          onChange={event => onName(event.target.value)} />}
      </Field>
      {both && <SegmentedControl<"equipment" | "routes"> ariaLabel={`${group.name} choices`} fullWidth
        className="[&_button]:min-h-11 sm:[&_button]:min-h-9" value={tab} onValueChange={setTab}
        items={[{ value: "equipment", label: "Equipment" }, { value: "routes", label: "Routes" }]} />}
      {showEquipment ? (
        <SystemPicker key="equipment" label={`Find ${group.name} equipment`} placeholder="Name, room, model or symbol"
          limit={SYSTEM_MEMBER_LIMIT} selected={units.map(row => row.id)} onChange={ids => onChange("equipment", ids)}
          options={equipment.map(row => ({
            value: row.id, label: row.name,
            hint: [row.locationPath, SYMBOL_LABEL[row.houseSymbol], row.reference].filter(Boolean).join(" · "),
          }))} />
      ) : (
        <SystemPicker key="routes" label={`Find ${group.name} routes`} placeholder="Name, Ref, room or endpoint"
          limit={HOUSE_SETUP_ROUTE_LIMIT} selected={runs.map(row => row.id)} onChange={ids => onChange("routes", ids)}
          options={routes.map(row => ({ value: row.id, label: row.name, hint: routeDetails(row) }))} />
      )}
    </div>
  );
}

function GroupRow({ review, error, picks, update, onName }: {
  review: Review;
  error?: string;
  picks: Picks;
  update: (next: Picks) => void;
  onName: (name: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const summaryId = useId();
  const { group, checked, name, skipped, equipment, routes, units, runs } = review;
  const Icon = icons[group.key];
  const available = equipment.length + routes.length;
  const picked = units.length + runs.length;
  const planned = group.equipment.length + group.routes.length - available;
  const types = [...new Set([
    ...equipment.map(row => SYMBOL_LABEL[row.houseSymbol]),
    ...routes.map(row => MEDIUM_LABELS[row.medium]),
  ])];
  const detail = types.slice(0, 2).join(", ") + (types.length > 2 ? ` +${types.length - 2}` : "");
  const counts = checked ? composition(units.length, runs.length) : composition(equipment.length, routes.length);

  function toggle() {
    const paused = new Set(picks.skipped);
    if (checked) paused.add(group.key);
    else paused.delete(group.key);
    // Pausing a group keeps exceptions. Rechecking an entirely empty group
    // explicitly restores all its available choices.
    update({
      ...picks, skipped: paused,
      ...(!picked && {
        equipment: new Set([...picks.equipment, ...equipment.map(row => row.id)]),
        routes: new Set([...picks.routes, ...routes.map(row => row.id)]),
      }),
    });
  }

  function change(source: "equipment" | "routes", ids: string[]) {
    const next = new Set(picks[source]);
    for (const row of review[source]) next.delete(row.id);
    for (const id of ids) next.add(id);
    update({ ...picks, [source]: next });
  }

  return <div className="px-2 sm:px-3">
    <div className="flex items-center gap-1">
      <label className="flex min-h-14 min-w-0 flex-1 cursor-pointer items-center gap-2 py-2 has-disabled:cursor-default">
        <input type="checkbox" className="size-4 shrink-0 accent-accent" aria-label={group.name} aria-describedby={summaryId}
          checked={checked} disabled={!available} onChange={toggle} />
        <Icon className={cn("size-5 shrink-0", checked ? "text-accent-text" : "text-ink-3")} aria-hidden="true" />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <strong className="block font-medium text-ink">{name.trim() || group.name}</strong>
          <span id={summaryId} className="block text-xs leading-5 text-ink-2">
            {name.trim() && name.trim() !== group.name && <span className="sr-only">Named {name.trim()}. </span>}
            {!available ? `${planned} planned only` :
              <>
                {!checked && "Skipped · "}{counts}
                {checked && picked < available && ` · ${available - picked} left out`}
                {planned > 0 && ` · ${planned} planned excluded`}
              </>}
          </span>
          {error && !expanded && <span className="block text-xs text-overdue">{error}</span>}
        </span>
        <span className="hidden max-w-40 text-right text-xs leading-5 text-ink-2 sm:block">{detail}</span>
      </label>
      <Button variant="ghost" size="sm" className="min-h-11 min-w-11 text-accent-text"
        aria-label={`Edit ${group.name}`} aria-expanded={expanded && !!available && !skipped}
        disabled={!available || skipped} onClick={() => setExpanded(!expanded)}>
        <span className="hidden sm:inline">Edit</span>
        <ChevronDown aria-hidden="true" className={cn("size-4", expanded && !skipped && "rotate-180")} />
      </Button>
    </div>
    {expanded && !!available && !skipped && <GroupEditor review={review} error={error} onName={onName} onChange={change} />}
  </div>;
}

function SetupDialog({ draft, opener, close }: {
  draft: Draft;
  opener: RefObject<HTMLElement | null>;
  close: () => void;
}) {
  const router = useRouter();
  const [initial] = useState(() => initialPicks(draft.groups));
  const [{ picks, before }, setSelection] = useState<{ picks: Picks; before?: Picks }>({ picks: initial });
  const [names, setNames] = useState<Partial<Record<Key, string>>>({});
  const submitted = useRef<ReturnType<typeof submission> | null>(null);
  const success = useRef<HTMLParagraphElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const call = useAction(saveHouseSetup, {
    showErrorToast: false,
    keepUnconfirmedOn: ["account_changed", "unauthorized"],
    messages: {
      ...systemSessionMessages,
      system_setup_conflict: "A matching system was created during review. Close and refresh to see the remaining groups.",
      system_name_taken: "An active system already uses that name. Rename the group or refresh the suggestions.",
      system_routes_changed: "A selected route changed. Close and refresh to review its current details.",
      house_group_changed: "Selected equipment changed. Close and refresh to review its current details.",
      system_request_conflict: "This save belongs to another selection. Close and refresh to check the saved systems.",
    },
  });
  const saved = call.data?.systems;
  useLayoutEffect(() => { if (saved) success.current?.focus(); }, [saved]);

  const reviews = draft.groups.map(group => reviewGroup(group, picks, names[group.key] ?? group.name));
  const selected = reviews.filter(row => row.checked);
  const units = selected.flatMap(row => row.units);
  const runs = selected.flatMap(row => row.runs);
  const planned = units.filter(row => row.status === "planned").length + runs.filter(row => row.lifecycle === "planned").length;
  const plannedTotal = draft.groups.reduce((n, group) => n + group.equipment.filter(row => row.status === "planned").length
    + group.routes.filter(row => row.lifecycle === "planned").length, 0);
  const available = reviews.reduce((n, row) => n + row.equipment.length + row.routes.length, 0);
  const conflicts = new Map<Key, string>();
  const byName = Map.groupBy(selected, row => systemNameKey(row.name));
  for (const [name, rows] of byName) {
    const error = !name ? "Enter a name." : draft.activeNames.has(name) ? "An active system uses this name."
      : rows.length > 1 ? "Two selected groups have the same name." : "";
    if (error) for (const row of rows) conflicts.set(row.group.key, error);
  }
  const limits = [
    units.length > SYSTEM_MEMBER_LIMIT && quantity(units.length - SYSTEM_MEMBER_LIMIT, "unit"),
    runs.length > HOUSE_SETUP_ROUTE_LIMIT && quantity(runs.length - HOUSE_SETUP_ROUTE_LIMIT, "route"),
  ].filter(Boolean);
  const invalid = !selected.length || conflicts.size > 0 || limits.length > 0;
  const locked = call.pending || call.unconfirmed;

  function edit() {
    submitted.current = null;
    if (call.error) call.reset();
  }
  function update(next: Picks) {
    edit();
    setSelection({ picks: next, before: picks });
  }
  function selectAll() {
    // Reset the choices in scope, keeping any individual planned exceptions
    // while planned items are turned off.
    const equipment = new Set(picks.equipment);
    const routes = new Set(picks.routes);
    for (const row of reviews) {
      for (const unit of row.equipment) equipment.add(unit.id);
      for (const run of row.routes) routes.add(run.id);
    }
    update({ ...picks, equipment, routes, skipped: new Set() });
  }
  function submit() {
    if (call.pending || saved || invalid) return;
    // A lost response can arrive after a page refresh has changed the suggestions.
    // Only the original request can confirm that save.
    submitted.current ??= submission(draft, selected, call.idempotencyKey);
    call.run(submitted.current);
  }
  function cancel() {
    if (call.pending || (call.unconfirmed && !window.confirm("The systems may have been saved. Leave without confirming?"))) return;
    returnFocus.current = (saved?.[0] && document.getElementById(saved[0].id)) ?? opener.current;
    close();
    if (call.error) router.refresh();
  }

  return <>
    <SystemSaveGuard active={!saved && (locked || picks !== initial || Object.keys(names).length > 0)} />
    <Dialog open size="lg" hideClose returnFocusRef={returnFocus} onOpenChange={open => { if (!open) cancel(); }}
      title={saved ? "Systems created" : "Set up my systems"}
      description={saved ? undefined : "Each checked group becomes one system. Expand a group to rename it or choose individual items."}
      footer={saved ? <Button variant="primary" className={touch} onClick={cancel}>Done</Button> : <>
        {call.error && <p role="alert" className="w-full text-sm text-overdue">{call.error}</p>}
        {conflicts.size > 0 && <p role="alert" className="w-full text-sm text-overdue">Give each checked group a unique name.</p>}
        {!!limits.length && <p role="alert" className="w-full text-sm text-overdue">
          Leave out {limits.join(" and ")} to save up to {SYSTEM_MEMBER_LIMIT} units and {HOUSE_SETUP_ROUTE_LIMIT} routes.
        </p>}
        <p role="status" aria-label="Setup totals" aria-atomic="true"
          className="mr-auto w-full text-xs leading-5 text-ink-2 sm:w-auto">
          <strong className="font-semibold text-ink">{quantity(selected.length, "system")}</strong>
          {` · ${quantity(units.length, "unit")} · ${quantity(runs.length, "route")}`}
          {planned > 0 && ` · ${planned} planned`}
        </p>
        <Button className={touch} variant="ghost" onClick={cancel} disabled={call.pending}>
          {call.error && !call.unconfirmed ? "Close and refresh" : "Cancel"}
        </Button>
        <Button className={touch} variant="primary" disabled={invalid} loading={call.pending} onClick={submit}>
          {call.unconfirmed ? "Confirm save" : `Create ${quantity(selected.length, "system")}`}
        </Button>
      </>}>
      {saved ? <>
        <p ref={success} tabIndex={-1} className={cn("mb-2 leading-5", focusRing)}>
          Open a system to see its equipment and routes, or start a maintenance plan for the whole group.
        </p>
        <ul className="divide-y divide-line">
          {saved.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-x-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <Check className="size-5 shrink-0 text-ok" aria-hidden="true" />
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <p className="font-medium text-ink">{row.name}</p>
                <p className="text-xs leading-5">{composition(row.unitCount, row.routeCount)}</p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Link prefetch={false} href={`/equipment/systems?system=${encodeURIComponent(row.id)}`}
                onNavigate={close} aria-label={`Open system · ${row.name}`}
                className={cn(buttonClasses({ size: "sm" }), touch)}>Open system</Link>
              <Link prefetch={false} scroll={false} href={`/plans/new?system=${encodeURIComponent(row.id)}`}
                onNavigate={close} aria-label={`Start a plan · ${row.name}`}
                className={cn(buttonClasses({ size: "sm", variant: "ghost" }), touch, "text-accent-text")}>
                <CalendarPlus aria-hidden="true" className="size-4" />Start a plan
              </Link>
            </div>
          </li>)}
        </ul>
      </> : <fieldset disabled={locked} className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          {plannedTotal > 0 && <label className="flex min-h-11 cursor-pointer items-center gap-2">
            <input aria-label="Include planned items" type="checkbox" className="size-4 accent-accent" checked={picks.planned}
              onChange={event => update({ ...picks, planned: event.target.checked })} />
            Include planned items ({plannedTotal})
          </label>}
          <div className="flex flex-wrap gap-1">
            <Button className={touch} size="sm" disabled={!selected.length}
              onClick={() => update({ ...picks, skipped: new Set(draft.groups.map(group => group.key)) })}>Clear all</Button>
            <Button className={touch} size="sm" disabled={available === units.length + runs.length}
              onClick={selectAll}>Select all</Button>
            <Button className={touch} size="sm" variant="ghost" icon={<Undo2 className="size-4" aria-hidden="true" />}
              disabled={!before} onClick={() => { if (before) { edit(); setSelection({ picks: before }); } }}>Undo</Button>
          </div>
        </div>
        <div className="divide-y divide-line rounded-lg border border-line">
          {reviews.map(review => <GroupRow key={review.group.key} review={review} picks={picks} update={update}
            error={conflicts.get(review.group.key)}
            onName={name => { edit(); setNames({ ...names, [review.group.key]: name }); }} />)}
        </div>
        <p className="text-xs leading-5 text-ink-2">
          Groups use saved equipment symbols and route types. Drawings, room coverage and existing systems stay unchanged.
        </p>
      </fieldset>}
    </Dialog>
  </>;
}

/** Leave the individual equipment and route tools below this one-pass setup.
 * The dialog owns its original snapshot even as a successful write removes
 * the last suggestion from the refreshed page. */
export function HouseSetup({ candidates, choices, systems, accountId }: {
  candidates: HouseGroupCandidate[];
  choices: SystemRoute[];
  systems: SystemRow[];
  accountId: string;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const suggestions = useMemo(() => houseSetupGroups(candidates, choices, systems), [candidates, choices, systems]);
  const groups = draft?.groups ?? suggestions;
  if (!groups.length) return null;
  const equipment = groups.flatMap(group => group.equipment);
  const routes = groups.flatMap(group => group.routes);
  const planned = equipment.filter(row => row.status === "planned").length
    + routes.filter(row => row.lifecycle === "planned").length;
  const sources = [
    { count: equipment.length, noun: "unit", icon: Box },
    { count: routes.length, noun: "route", icon: Route },
    { count: groups.length, noun: "system", icon: Layers },
  ].filter(source => source.count > 0);

  return <>
    <section aria-label="Suggested systems"
      className="grid items-center gap-3 rounded-xl border border-accent/25 bg-linear-to-br from-accent-soft to-surface p-4 shadow-panel lg:grid-cols-[1fr_auto] lg:gap-x-6">
      <div>
        <h2 className="font-semibold text-ink">Group what’s already in House</h2>
        <p className="mt-1 text-sm leading-5 text-ink-2">
          Review groups based on saved symbols and route types. One plan can cover a whole system.
        </p>
      </div>
      <div className="flex items-center justify-between gap-1 rounded-lg border border-line bg-surface px-2 py-3 lg:row-span-2 lg:gap-3 lg:px-4">
        {sources.map(({ count, noun, icon: Icon }, index) => {
          const last = index === sources.length - 1;
          const Join = last ? ArrowRight : Plus;
          return <div key={noun} className="contents">
            {index > 0 && <Join className="size-4 shrink-0 text-accent-text" aria-hidden="true" />}
            <div className={cn("flex flex-1 flex-col items-center gap-1 text-xs lg:min-w-20", last ? "text-accent-text" : "text-ink-2")}>
              <Icon className="size-5" aria-hidden="true" />
              <span className="sr-only">{quantity(count, noun)}</span>
              <span aria-hidden="true" className="vh-tnum text-xl font-semibold leading-6">{count}</span>
              <span aria-hidden="true">{noun}{count === 1 ? "" : "s"}</span>
            </div>
          </div>;
        })}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button variant="primary" aria-haspopup="dialog" className="min-h-11 w-full sm:w-auto"
          iconTrailing={<ArrowRight aria-hidden="true" className="size-4" />}
          onClick={event => {
            opener.current = event.currentTarget;
            setDraft({
              groups, accountId,
              activeNames: new Set(systems.filter(row => row.status === "active").map(row => systemNameKey(row.name))),
            });
          }}>Set up my systems</Button>
        {planned > 0 && <span className="text-xs leading-5 text-ink-2">
          Includes {planned} planned {planned === 1 ? "item" : "items"}, off by default.
        </span>}
      </div>
    </section>
    {draft && <SetupDialog draft={draft} opener={opener} close={() => setDraft(null)} />}
  </>;
}
