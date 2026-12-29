import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type { Route } from "next";
import { ChevronRight, MapPin } from "lucide-react";
import { houseRouteHref } from "@/house/store/urlSync";
import { SYSTEM_KIND_LABEL } from "@/features/assets/labels";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { matchesSymbol, routeEquipmentShortlist, symbolOptions } from "@/features/assets/houseSymbols";
import { SYMBOL_LABEL } from "@/house/model/placementSymbols";
import type { HouseGroupCandidate } from "@/server/queries/assets/houseGroups";
import { systemsScope, type RouteFocus } from "@/features/assets/routeFocus";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { useAction } from "@/features/settings/actionClient";
import { showSavedSystem, SystemSaveGuard, systemSessionMessages } from "./SystemSaveGuard";
import { routeSetupConflict, routeSetupTarget } from "@/features/assets/routeSetup";
import { RouteSetupDialog, type RouteSetup } from "./RouteSetupDialog";
import { MEDIUM_LABELS, systemOfMedium } from "@/features/projects/infraMedium";
import { ROUTE_SYSTEM_LABEL } from "@/house/model/propertyTree";
import type { RouteSystem } from "@/house/model/types";
import { changeSystemRoutes } from "@/server/actions/assets/systemRoutes";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import type { SystemRow } from "@/server/queries/assets/systems";
import { Button, Dialog, EmptyState, Field, Input, SegmentedControl, Select } from "@/ui";
import { SystemPicker } from "./SystemPicker";
import { matchingSystems, NameReview, systemOptions } from "./NameReview";

type Target = Pick<SystemRow, "id" | "name" | "kind" | "status" | "updatedAtMs">;
type EquipmentReview = { accountId: string; candidates: HouseGroupCandidate[] };
type Draft = { initialRoute?: SystemRoute } & (
  | { system: Target; accountId: string; choices: SystemRoute[]; operation: "link" | "unlink" }
  | (EquipmentReview & { group: RouteSystem | "all"; systems: Target[]; choices: SystemRoute[]; operation: "organize";
      reviewAll?: boolean; source?: Target })
);
type Destination = { mode: "existing" | "new"; id: string; name: string; kind: string };
type Stage = "installed" | "planned" | "all";
const routeLimit = 200;

export function routeDetails(route: SystemRoute) {
  const state = route.lifecycle === "removed" ? "Removed" : route.lifecycle === "planned" ? "Planned" : "Installed";
  return [
    MEDIUM_LABELS[route.medium], route.nominalSize, state, route.reference,
    !route.available && route.lifecycle !== "removed" && "Needs review",
    route.certainty === "unknown" ? "Path unknown" : `Path ${route.certainty}`,
    route.isEstimated && route.certainty !== "inferred" && "Estimated",
    route.lengthM !== null && `${route.lengthM.toFixed(1)} m drawn`,
    route.places.join(" → "), route.endpoints.join(" / "),
  ].filter(Boolean).join(" · ");
}

function quantity(count: number) {
  return `${count} ${count === 1 ? "route" : "routes"}`;
}

/** Narrow the initial view for a familiar kind. No match is automatically selected. */
function initialType(kind: Target["kind"], types: RouteSystem[]) {
  const value = kind === "networking" ? "network" : kind === "wastewater" ? "drainage" : kind;
  return types.find(type => type === value && type !== "other") ?? "all";
}

/** Suggest an editable name and kind only when all selected runs have the same known type. */
function destinationFor(reviewed: SystemRoute[], systems: Target[]): Destination {
  const groups = new Set(reviewed.map(route => systemOfMedium(route.medium)));
  const suggestion = groups.size === 1 ? routeSetupTarget(reviewed[0]!.medium) : null;
  const kind = suggestion?.kind ?? "";
  const label = suggestion?.name ?? "";
  const taken = matchingSystems(systems, label).length > 0;
  const existing = taken || systems.some(row => !kind || row.kind === kind);
  return { mode: existing ? "existing" : "new", id: "", name: taken ? "" : label, kind };
}

/** A matching symbol narrows the initial list. Only checked units join the system. */
function RouteEquipment({ candidates, kind, selected, onChange }: {
  candidates: HouseGroupCandidate[];
  kind: string;
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const [filter, setFilter] = useState(() => {
    const group = kind === "networking" ? "network" : kind === "wastewater" ? "water"
      : kind === "heating" ? "heat" : kind;
    return candidates.some(row => matchesSymbol(group, row.houseSymbol)) ? group : "";
  });
  const symbols = useMemo(() => candidates.map(row => row.houseSymbol), [candidates]);
  const options = useMemo(() => candidates.map(row => ({
    value: row.id, label: row.name,
    hint: [row.locationPath, SYMBOL_LABEL[row.houseSymbol], row.reference].filter(Boolean).join(" · "),
  })), [candidates]);
  return (
    <div className="space-y-2 pb-3">
      <p className="text-xs leading-5 text-ink-2">
        Choose ungrouped equipment with saved House symbols. Only checked units will join.
      </p>
      <SystemPicker label="Find equipment from House" placeholder="Name, room, model or symbol"
        limit={SYSTEM_MEMBER_LIMIT} options={options} selected={selected} onChange={onChange}
        scope={{
          ids: new Set(candidates.filter(row => matchesSymbol(filter, row.houseSymbol)).map(row => row.id)),
          controls: <Select ariaLabel="Equipment symbol" value={filter || "__all"}
            options={symbolOptions(symbols, symbols, filter, "systems")}
            onValueChange={value => setFilter(value === "__all" ? "" : value)} />,
        }} />
    </div>
  );
}

function RouteDialog({ draft, onClose, opener, active = true, onMove }: {
  draft: Draft;
  onMove?: (id: string, count: number) => void;
  active?: boolean;
  onClose: () => void;
  opener: React.RefObject<HTMLElement | null>;
}) {
  const router = useRouter();
  const { choices, operation, initialRoute } = draft;
  const source = draft.operation === "organize" ? draft.source : undefined;
  const link = operation !== "unlink";
  const verb = source ? "Move" : link ? "Link" : "Unlink";
  const types = [...new Set(choices.map(route => systemOfMedium(route.medium)))];
  const [type, setType] = useState<RouteSystem | "all">(() => draft.operation === "organize" ? draft.group
    : link ? initialType(draft.system.kind, types) : "all");
  const typed = choices.filter(route => type === "all" || systemOfMedium(route.medium) === type);
  const installed = typed.filter(route => route.lifecycle === "installed").length;
  const mixed = installed > 0 && installed < typed.length;
  // Only an explicit group review starts with multiple checks. Keep the snapshot when going Back.
  const reviewAll = draft.operation === "organize" && !initialRoute && draft.reviewAll && typed.length <= routeLimit;
  const [stage, setStage] = useState<Stage>(() => {
    if (!link || (reviewAll && mixed)) return "all";
    return initialRoute?.lifecycle === "planned" || !installed ? "planned" : "installed";
  });
  const [selected, setSelected] = useState<string[]>(() => initialRoute ? [initialRoute.id]
    : reviewAll ? typed.map(route => route.id) : []);
  const ids = new Set(selected);
  const reviewed = choices.filter(route => ids.has(route.id));
  const planned = reviewed.filter(route => route.lifecycle === "planned").length;
  const options = useMemo(() => choices.map(route => ({
    value: route.id, label: route.name, hint: routeDetails(route),
  })), [choices]);
  const [review, setReview] = useState(operation === "organize" && Boolean(initialRoute || reviewAll));
  const [edited, setEdited] = useState<Destination | null>(null);
  const activeSystems = draft.operation === "organize" ? draft.systems : [];
  const systems = source ? activeSystems.filter(row => row.id !== source.id) : activeSystems;
  const destination: Destination = edited ?? (source
    ? { mode: systems.length ? "existing" : "new", id: "", name: "", kind: source.kind }
    : destinationFor(reviewed, systems));
  const target = draft.operation === "organize"
    ? systems.find(row => row.id === destination.id) : draft.system;
  const choosing = operation === "organize" && !review;
  const creating = review && destination.mode === "new";
  const matches = creating ? matchingSystems(activeSystems, destination.name) : [];
  const [expanded, setExpanded] = useState(false);
  const [equipment, setEquipment] = useState<string[]>([]);
  const shortcuts = creating && draft.operation === "organize" && !expanded
    ? routeEquipmentShortlist(destination.kind, draft.candidates) : [];
  const outside = equipment.length - shortcuts.filter(row => equipment.includes(row.id)).length;
  const ready = selected.length > 0 && (choosing || (creating
    ? Boolean(destination.name.trim() && destination.kind && !matches.length) : Boolean(target)));
  const call = useAction(changeSystemRoutes, {
    keepUnconfirmedOn: ["account_changed", "unauthorized"],
    messages: {
      system_changed: "This system changed. Close and refresh to review it again.",
      ...systemSessionMessages,
      house_group_changed: "Equipment changed while you were choosing. Nothing was saved. Refresh and review the equipment again.",
      system_name_taken: "An active system already uses that name. Choose it or enter a different name.",
      system_routes_changed: "The route selection changed. Nothing was updated. Close and refresh to review the latest routes.",
    },
    showErrorToast: false,
    onSuccess: result => {
      const id = result.createdSystemId ?? target?.id;
      if (source && id) onMove?.(id, result.changedCount);
      onClose();
      // A late save must not take over a newly opened record or another route review.
      if (initialRoute && id) {
        const url = new URL(window.location.href);
        if (url.pathname === "/equipment/systems" && systemsScope(url.searchParams).routeId === initialRoute.id) {
          router.replace(`/equipment/systems?system=${encodeURIComponent(id)}`);
        }
      } else if (operation === "organize" && id && !source) showSavedSystem(router, id);
      else router.refresh();
    },
  });

  function update(patch: Partial<Destination>) {
    call.reset();
    setEdited({ ...destination, ...patch });
  }

  function proceed() {
    if (!ready || call.pending) return;
    if (choosing) {
      setReview(true);
      return;
    }
    const batch = {
      expectedAccountId: draft.accountId,
      routes: reviewed.map(({ id, modelRevisionId, updatedAtMs }) => ({ id, modelRevisionId, updatedAtMs })),
      idempotencyKey: call.idempotencyKey,
    };
    if (source) {
      const move = { ...batch, sourceSystemId: source.id, expectedSourceUpdatedAtMs: source.updatedAtMs };
      if (creating) call.run({ ...move, operation: "split", name: destination.name.trim(), kind: destination.kind });
      else if (target) call.run({ ...move, operation: "move", systemId: target.id, expectedSystemUpdatedAtMs: target.updatedAtMs });
    } else if (creating && draft.operation === "organize") {
      const selectedIds = new Set(equipment);
      call.run({ ...batch, operation: "create", name: destination.name.trim(), kind: destination.kind,
        ...(equipment.length ? { equipment: {
          accountId: draft.accountId,
          rows: draft.candidates.filter(row => selectedIds.has(row.id))
            .map(({ id, reviewHash }) => ({ assetId: id, reviewHash })),
        } } : {}),
      });
    } else if (target) {
      call.run({ ...batch, operation: link ? "link" : "unlink",
        systemId: target.id, expectedSystemUpdatedAtMs: target.updatedAtMs });
    }
  }

  function cancel() {
    if (call.pending) return;
    if (call.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?")) return;
    onClose();
  }

  return (
    <>
    <SystemSaveGuard active={call.unconfirmed} />
    <Dialog open={active} size="lg" returnFocusRef={opener} onOpenChange={open => { if (!open) cancel(); }}
      title={<span className="line-clamp-2 [overflow-wrap:anywhere]">{source
        ? `Move routes from ${source.name}` : draft.operation === "organize"
        ? review ? `Add ${quantity(reviewed.length)} to a system` : "Organize routes"
        : `${verb} routes ${link ? "to" : "from"} ${draft.system.name}`}</span>}
      description={source ? "Only the selected routes move. Both systems keep their equipment, coverage and work." :
        review ? "The paths and their installation status stay as drawn in House." :
        link ? "Only unassigned routes are shown." :
        "Drawings, photos and route history stay in House."}
      footer={<>
        {call.error && <p role="alert" className="w-full text-sm text-overdue">{call.error}</p>}
        {!review && planned > 0 && <span className="mr-auto text-xs text-ink-2">{planned} planned</span>}
        {review && !initialRoute && !call.unconfirmed
          ? <Button className="min-h-11 sm:min-h-9" variant="ghost" disabled={call.pending}
            onClick={() => { call.reset(); setReview(false); }}>Edit selection</Button>
          : <Button className="min-h-11 sm:min-h-9" variant="ghost" disabled={call.pending} onClick={cancel}>Cancel</Button>}
        <Button className="min-h-11 sm:min-h-9" variant="primary" loading={call.pending} disabled={!ready}
          onClick={proceed}>
          {call.unconfirmed ? "Confirm save" : creating ? source ? "Create and move" : "Create and link"
            : `${choosing ? "Review" : verb} ${selected.length ? quantity(selected.length) : "routes"}`}
        </Button>
      </>}
    >
      {review && (
        <div className="space-y-3" inert={call.pending || call.unconfirmed}>
          {systems.length > 0 && (
            <SegmentedControl<Destination["mode"]> ariaLabel="Destination" fullWidth
              className="[&_button]:min-h-11 sm:[&_button]:min-h-8" value={destination.mode}
              onValueChange={mode => update({ mode })}
              items={[{ value: "existing", label: "Existing system" }, { value: "new", label: "New system" }]} />
          )}
          {creating ? (
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
              <Field label="Name" required>
                {({ id }) => <Input id={id} required maxLength={200} value={destination.name}
                  onChange={event => update({ name: event.target.value })} />}
              </Field>
              <Field label="Kind" required>
                {({ id }) => <Select id={id} required value={destination.kind} onValueChange={kind => update({ kind })}
                  options={Object.entries(SYSTEM_KIND_LABEL).map(([value, label]) => ({ value, label }))} />}
              </Field>
            </div>
          ) : (
            <Field label="System" required>
              {({ id }) => <Select id={id} required placeholder="Choose a system" value={destination.id}
                onValueChange={id => update({ id })}
                options={systemOptions(activeSystems, row => SYSTEM_KIND_LABEL[row.kind]).filter(row => row.value !== source?.id)} />}
            </Field>
          )}
          {creating && source && matches.some(row => row.id === source.id) && (
            <p className="text-sm text-overdue">Choose a name different from the current system.</p>
          )}
          {creating && <NameReview matches={matches.filter(row => row.id !== source?.id)}
            onUse={id => update({ mode: "existing", id })} />}
          {shortcuts.length > 0 && <fieldset className="min-w-0">
            <legend className="text-sm font-medium">Include equipment by symbol (optional)</legend>
            {shortcuts.map(row => {
              const checked = equipment.includes(row.id);
              return <label key={row.id} className="flex min-h-11 cursor-pointer items-start gap-2 py-2 text-sm">
                <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={checked}
                  disabled={!checked && equipment.length >= SYSTEM_MEMBER_LIMIT}
                  onChange={() => {
                    call.reset();
                    setEquipment(checked ? equipment.filter(id => id !== row.id) : [...equipment, row.id]);
                  }} />
                <span className="min-w-0 [overflow-wrap:anywhere]">{row.name}
                  <span className="block text-xs leading-5 text-ink-2">
                    {[row.locationPath, SYMBOL_LABEL[row.houseSymbol], row.reference].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </label>;
            })}
            {outside > 0 && <p className="text-xs text-ink-2">{outside} more selected in the full list below.</p>}
          </fieldset>}
          {creating && draft.operation === "organize" && draft.candidates.length > 0 && (
            <details className="rounded-md border border-line px-3" open={expanded}
              onToggle={event => setExpanded(event.currentTarget.open)}>
              <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium text-accent-text">
                {equipment.length ? `Equipment from House · ${equipment.length} selected` : "Add equipment from House (optional)"}
              </summary>
              {expanded && <RouteEquipment candidates={draft.candidates} kind={destination.kind}
                selected={equipment} onChange={ids => { call.reset(); setEquipment(ids); }} />}
            </details>
          )}
          {!creating && equipment.length > 0 && <p className="text-sm text-ink-2">
            Only routes will be linked. Your {equipment.length} equipment {equipment.length === 1 ? "choice applies" : "choices apply"} to New system.
          </p>}
          <div className="flex flex-wrap items-center justify-between gap-1">
            <p className="text-xs font-medium">{reviewed.length - planned} installed · {planned} planned</p>
            {initialRoute && !source && <Button size="sm" className="min-h-11 text-accent-text sm:min-h-8" variant="ghost"
              onClick={() => { call.reset(); setReview(false); }}>Edit selection</Button>}
          </div>
          <ul aria-label="Selected routes" tabIndex={0}
            className="max-h-56 divide-y divide-line overflow-y-auto rounded-md border border-line focus-visible:outline-ring">
            {reviewed.map(route => <li key={route.id} className="px-3 py-2 [overflow-wrap:anywhere]">
              <span className="font-medium text-ink">{route.name}</span>
              <span className="block text-xs leading-5 text-ink-2">{routeDetails(route)}</span>
            </li>)}
          </ul>
        </div>
      )}
      <div hidden={review} inert={call.pending || call.unconfirmed}>
        <SystemPicker label="Find routes" placeholder="Name, medium, room or endpoint" limit={routeLimit}
          options={options} selected={selected}
          onChange={next => { call.reset(); if (!next.length && !equipment.length) setEdited(null); setSelected(next); }}
          scope={{
            ids: new Set(typed.filter(route => stage === "all" || route.lifecycle === stage).map(route => route.id)),
            controls: <div className="flex flex-wrap gap-2">
              {types.length > 1 && <Select ariaLabel="Route type" className="min-w-36 flex-1" value={type}
                options={[{ value: "all", label: "All types" }, ...types.map(value => ({ value, label: ROUTE_SYSTEM_LABEL[value] }))]}
                onValueChange={value => {
                  setType(value as RouteSystem | "all");
                  if (link) {
                    const hasInstalled = choices.some(route => route.lifecycle === "installed" &&
                      (value === "all" || systemOfMedium(route.medium) === value));
                    setStage(hasInstalled ? "installed" : "planned");
                  }
                }} />}
              {link && <SegmentedControl<Stage> ariaLabel="Route status" value={stage} onValueChange={setStage} size="sm"
                className="max-w-full [&_button]:h-auto [&_button]:min-h-11 [&_button]:px-1.5 sm:[&_button]:min-h-9 sm:[&_button]:px-2.5"
                items={[
                  ...(mixed ? [{ value: "all" as const, label: `All (${typed.length})` }] : []),
                  { value: "installed", label: `Installed (${installed})`, disabled: !installed },
                  { value: "planned", label: `Planned (${typed.length - installed})`, disabled: installed === typed.length },
                ]} />}
            </div>,
          }}
        />
      </div>
    </Dialog>
    </>
  );
}

/** Keep the exact route visible above even a long system. The dialog owns its original
 * evidence across a refresh. Only a new route URL or an explicit reopen starts a new review. */
export function FocusedRoute({ active, focus, choices, systems, accountId, candidates }: EquipmentReview & {
  active: boolean;
  focus: RouteFocus | null;
  choices: SystemRoute[];
  systems: Target[];
}) {
  const opener = useRef<HTMLButtonElement>(null);
  const moveOpener = useRef<HTMLButtonElement>(null);
  const revealed = useRef(false);
  useLayoutEffect(() => {
    // A query-only navigation can reuse the scroller from another long system.
    // Reveal the route once without moving the reader on a refresh or a return from equipment.
    if (!active || revealed.current) return;
    const page = opener.current?.closest("[data-page-scroll]");
    if (page) {
      page.scrollTop = 0;
      revealed.current = true;
    }
  }, [active, focus?.route.id]);
  function snapshot({ route, system }: RouteFocus): Draft {
    if (system) return { initialRoute: route, operation: "unlink", accountId, system, choices: [route] };
    return {
      initialRoute: route, operation: "organize", group: systemOfMedium(route.medium), accountId, candidates,
      systems: systems.filter(row => row.status === "active"),
      choices: [route, ...choices.filter(row => row.id !== route.id)],
    };
  }
  const [draft, setDraft] = useState<Draft | null>(() =>
    active && focus && !focus.system ? snapshot(focus) : null);
  return <>
    {focus ? (
      <section aria-label="Route from House"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-4 py-3">
        <div className="min-w-0 flex-1 basis-64 space-y-1 [overflow-wrap:anywhere]">
          <p className="text-xs font-medium text-accent-text">
            {focus.system ? `Linked to ${focus.system.name}` : "Unassigned route"}
          </p>
          <h2 className="text-sm font-semibold">{focus.route.name}</h2>
          <p className="text-xs leading-5 text-ink-2">{routeDetails(focus.route)}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href={focus.href as Route} prefetch={false}
            className="inline-flex min-h-11 items-center gap-1 px-2 text-sm text-accent-text hover:underline">
            <MapPin aria-hidden="true" className="size-4" /> Locate in House
          </Link>
          {focus.system?.status === "active" && (
            <Button ref={moveOpener} size="sm" className="min-h-11 sm:min-h-9"
              onClick={() => {
                if (focus.system?.status !== "active") return;
                setDraft({
                  operation: "organize", source: focus.system, group: "all", accountId,
                  initialRoute: focus.route, choices: [focus.route], candidates: [],
                  systems: systems.filter(row => row.status === "active"),
                });
              }}>Move this route</Button>
          )}
          <Button ref={opener} size="sm" className="min-h-11 sm:min-h-9"
            onClick={() => setDraft(snapshot(focus))}>
            {focus.system ? "Unlink this route" : "Organize this route"}
          </Button>
        </div>
      </section>
    ) : (
      <EmptyState title="Route unavailable"
        description="This link doesn’t identify a single current route. Open All systems to review the available routes." />
    )}
    {draft && <RouteDialog draft={draft} active={active}
      opener={draft.operation === "organize" && draft.source ? moveOpener : opener} onClose={() => setDraft(null)} />}
  </>;
}

/** Begin with the paths that exist in House, even if the household has no systems yet. */
export function UnassignedRoutes({ choices, systems, accountId, candidates }: EquipmentReview & { choices: SystemRoute[]; systems: Target[] }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [setup, setSetup] = useState<RouteSetup | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  if (!choices.length && !draft && !setup) return null;
  const groups = Map.groupBy(choices, row => systemOfMedium(row.medium));
  const active = systems.filter(row => row.status === "active");
  const eligible = [...groups.values()].flatMap(rows => {
    const target = routeSetupTarget(rows[0]!.medium);
    return target && !routeSetupConflict(target, active) ? [{ ...target, rows }] : [];
  }).sort((a, b) => b.rows.length - a.rows.length);
  const offer = eligible.length > 1 && eligible.reduce((total, group) => total + group.rows.length, 0) <= routeLimit;
  const planned = choices.filter(row => row.lifecycle === "planned").length;
  function open(button: HTMLElement, group: RouteSystem, reviewAll = false) {
    opener.current = button;
    setDraft({ operation: "organize", group, choices, reviewAll, accountId, candidates,
      systems: systems.filter(row => row.status === "active") });
  }
  return (
    <section aria-label="Unassigned routes" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface px-4 py-3">
      <div>
        <h2 className="text-sm font-semibold">Unassigned routes in House</h2>
        <p className="mt-1 text-xs text-ink-2">{choices.length - planned} installed · {planned} planned</p>
      </div>
      <div className="flex w-full flex-wrap gap-2 sm:w-auto">
        {offer && <Button size="sm" variant="primary" aria-haspopup="dialog" className="min-h-11 w-full sm:min-h-9 sm:w-auto"
          onClick={event => {
            opener.current = event.currentTarget;
            setSetup({ accountId, groups: eligible.map(group => ({
              ...group, equipment: routeEquipmentShortlist(group.kind, candidates),
            })) });
          }}>Review {eligible.length} systems</Button>}
        {[...groups.entries()].sort((a, b) => b[1].length - a[1].length).map(([group, rows]) => {
          const label = ROUTE_SYSTEM_LABEL[group];
          const review = rows.length === 1 ? "Review" : "Review all";
          return (
            <div key={group} className="flex w-full items-center rounded-md border border-line sm:w-auto">
              <Button size="sm" variant="ghost" aria-haspopup="dialog"
                className="min-h-11 flex-1 justify-start text-ink sm:min-h-9"
                onClick={event => open(event.currentTarget, group)}>
                {label} <span className="vh-tnum text-ink-2">{rows.length}</span>
                <ChevronRight className="ml-auto size-4 text-ink-3" aria-hidden="true" />
              </Button>
              {rows.length <= routeLimit && <>
                <span aria-hidden="true" className="h-5 w-px bg-line" />
                <Button size="sm" variant="ghost" aria-haspopup="dialog"
                  className="min-h-11 text-accent-text sm:min-h-9"
                  aria-label={`${review} ${rows.length} ${label} ${rows.length === 1 ? "route" : "routes"}`}
                  onClick={event => open(event.currentTarget, group, true)}>
                  {review}
                </Button>
              </>}
            </div>
          );
        })}
      </div>
      {setup && <RouteSetupDialog draft={setup} opener={opener} close={() => setSetup(null)} describe={routeDetails} />}
      {draft && <RouteDialog draft={draft} opener={opener} onClose={() => setDraft(null)} />}
    </section>
  );
}

export function SystemRoutes({ system, linked, available, accountId, destinations }: {
  accountId: string;
  destinations?: Target[];
  system: Target;
  linked: SystemRoute[];
  available: SystemRoute[];
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [expanded, setExpanded] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const canLink = system.status === "active" && available.length > 0;
  const [moved, setMoved] = useState<{ id: string; count: number } | null>(null);
  const destination = moved && destinations &&
    systemOptions(destinations, row => SYSTEM_KIND_LABEL[row.kind]).find(row => row.value === moved.id);
  if (!linked.length && !canLink && !draft && !moved) return null;
  const installed = linked.filter(route => route.available && route.lifecycle === "installed").length;
  const planned = linked.filter(route => route.available && route.lifecycle === "planned").length;
  const historical = linked.length - installed - planned;
  const counts = [installed && `${installed} installed`, planned && `${planned} planned`,
    historical && `${historical} removed or needing review`].filter(Boolean).join(" · ");

  return (
    <section aria-label="System routes" className="border-b border-line py-2 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 aria-live="polite" aria-atomic="true" className="font-medium">Routes ({linked.length})</h3>
        <div className="flex flex-wrap gap-2">
          {canLink && <Button size="sm" className="min-h-11 sm:min-h-9" onClick={event => {
            opener.current = event.currentTarget;
            setDraft({ operation: "link", accountId, system, choices: available });
          }}>Link routes</Button>}
          {linked.length > 0 && <Button variant="ghost" size="sm" className="min-h-11 sm:min-h-9" onClick={event => {
            opener.current = event.currentTarget;
            setDraft({ operation: "unlink", accountId, system, choices: linked });
          }}>Unlink routes</Button>}
        </div>
      </div>
      {moved && <p role="status" className="flex flex-wrap items-center gap-x-2 py-1 text-sm">
        Moved {quantity(moved.count)}.
        {destination && <Link prefetch={false} href={`/equipment/systems?system=${encodeURIComponent(destination.value)}`}
          className="inline-flex min-h-11 items-center font-medium text-accent-text underline sm:min-h-9">
          Open {destination.label}
        </Link>}
        <Button size="sm" variant="ghost" className="min-h-11 sm:min-h-9" onClick={() => setMoved(null)}>Dismiss</Button>
      </p>}
      {linked.length > 0 && <details onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary className="cursor-pointer py-2 text-accent-text">{counts}</summary>
        {expanded && <LinkedRoutes routes={linked} installed={installed} planned={planned} historical={historical}
          onMove={destinations && system.status === "active" ? (button, rows) => {
            opener.current = button;
            setDraft({ operation: "organize", source: system, group: "all", choices: rows, accountId, candidates: [],
              systems: destinations.filter(row => row.status === "active"), reviewAll: true });
          } : undefined} />}
      </details>}
      {draft && <RouteDialog draft={draft} opener={opener} onMove={(id, count) => setMoved({ id, count })}
        onClose={() => setDraft(null)} />}
    </section>
  );
}

const pageSize = 12;

/** Leave long route lists out of the DOM until opened. Browsing never starts an edit. */
function LinkedRoutes({ routes, installed, planned, historical, onMove }: {
  routes: SystemRoute[]; installed: number; planned: number; historical: number;
  onMove?: (button: HTMLElement, rows: SystemRoute[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [stage, setStage] = useState("all");
  const [limit, setLimit] = useState(pageSize);
  const indexed = useMemo(() => routes.map(route => ({
    route,
    stage: route.available && route.lifecycle !== "removed" ? route.lifecycle : "historical",
    detail: routeDetails(route),
  })), [routes]);
  const terms = searchTerms(query);
  const matches = indexed.filter(item => (stage === "all" || item.stage === stage) &&
    matchesSearchTerms(terms, [item.route.name, item.detail, ROUTE_SYSTEM_LABEL[systemOfMedium(item.route.medium)]]));
  const filtered = stage !== "all" || Boolean(query);
  // Capture the complete result set, independent of the number of expanded rows.
  const movable = matches.flatMap(item => item.stage === "historical" ? [] : [item.route]);
  const options = [
    { value: "all", label: `All (${routes.length})` },
    { value: "installed", label: `Installed (${installed})`, count: installed },
    { value: "planned", label: `Planned (${planned})`, count: planned },
    { value: "historical", label: `Removed or needs review (${historical})`, count: historical },
  ].filter(item => item.count !== 0 || item.value === stage);
  return <>
    {(routes.length > 6 || options.length > 2 || filtered) && (
      <div className="my-1 flex flex-wrap items-center gap-2">
        <Input type="search" aria-label="Find linked routes" placeholder="Name, medium, room or endpoint"
          className="min-h-11 min-w-0 md:min-h-9" value={query} onChange={event => {
            setQuery(event.target.value); setLimit(pageSize);
          }} />
        {(options.length > 2 || stage !== "all") && <Select ariaLabel="Linked route status" value={stage}
          className="min-h-11 min-w-36 flex-1 md:min-h-9" options={options}
          onValueChange={value => { setStage(value); setLimit(pageSize); }} />}
        {filtered && <Button variant="ghost" size="sm" className="min-h-11 md:min-h-9"
          onClick={() => { setQuery(""); setStage("all"); setLimit(pageSize); }}>Clear filters</Button>}
      </div>
    )}
    {(filtered || matches.length > pageSize) && <p role="status" className="text-xs leading-5 text-ink-2">
      {matches.length ? `${Math.min(limit, matches.length)} of ${quantity(matches.length)} shown` : "No matching routes."}
    </p>}
    {onMove && movable.length > 0 && <div className="flex flex-wrap items-center gap-2 py-1">
      {movable.length > routeLimit ? <p className="text-xs text-ink-2">Narrow to {routeLimit} routes to move them together.</p> :
        <Button size="sm" className="min-h-11 sm:min-h-9" onClick={event => onMove(event.currentTarget, movable)}>
          Move {movable.length} {filtered ? "matching " : ""}{movable.length === 1 ? "route" : "routes"}
        </Button>}
      {movable.length < matches.length && <span className="text-xs text-ink-2">
        {matches.length - movable.length} removed or needing review will stay here.
      </span>}
    </div>}
    <ul className="grid gap-x-4 sm:grid-cols-2">
      {matches.slice(0, limit).map(({ route, detail }) => {
        const href = route.available && route.lifecycle !== "removed" && houseRouteHref(route.id);
        return <li className="flex min-w-0 items-center gap-1 py-2" key={route.id}>
          <div className="min-w-0 flex-1">
            <span className="font-medium">{route.name}</span>
            <span className="block text-xs leading-5 text-ink-2">{detail}</span>
          </div>
          {href && <Link href={href as Route} prefetch={false}
            aria-label={`Locate ${route.name} in House${route.reference ? " · " + route.reference : ""}`}
            className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-accent-text hover:bg-surface-2">
            <MapPin aria-hidden="true" className="size-4" /> Locate
          </Link>}
        </li>;
      })}
    </ul>
    {matches.length > limit && <Button size="sm" className="min-h-11 md:min-h-9"
      onClick={() => setLimit(limit + pageSize)}>Show {Math.min(pageSize, matches.length - limit)} more</Button>}
  </>;
}
