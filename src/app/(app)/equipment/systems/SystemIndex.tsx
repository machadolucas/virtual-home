import Link from "next/link";
import type { Route } from "next";
import { useState, type ReactNode } from "react";
import { ArrowDown, CalendarPlus, ChevronRight, Droplets, Fan, Flame, Layers, Network, Search, Shield, Sprout, Waves, X, Zap } from "lucide-react";
import { SYSTEM_KIND_LABEL, SYSTEM_STATUS_LABEL } from "@/features/assets/labels";
import { normaliseSearchText, searchTerms } from "@/features/search/terms";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import type { SystemRow } from "@/server/queries/assets/systems";
import type { MemberWork, SystemWork } from "@/server/queries/maintenance/systemWork";
import { Button, IconButton, Input, cn } from "@/ui";
import { memberDetails } from "./MemberList";
import { routeDetails } from "./SystemRoutes";

const icons = {
  electrical: Zap, networking: Network, security: Shield, heating: Flame, ventilation: Fan,
  water: Droplets, wastewater: Waves, irrigation: Sprout, other: Layers,
};

type Item = { id: string; label: string; details: string; href: string; kind: string };

type Props = {
  systems: SystemRow[];
  labels: ReadonlyMap<string, string>;
  hints: ReadonlyMap<string, string>;
  work: ReadonlyMap<string, SystemWork>;
  memberWork: ReadonlyMap<string, MemberWork>;
  routes: ReadonlyMap<string | null, SystemRoute[]>;
  edit: (row: SystemRow) => ReactNode;
  setup: boolean;
};

function matches(row: SystemRow, label: string, runs: SystemRoute[], care: SystemWork | undefined, jobs: MemberWork | undefined,
  hints: Props["hints"], terms: string[]) {
  if (!terms.length) return [];
  const text = normaliseSearchText([label, SYSTEM_KIND_LABEL[row.kind], SYSTEM_STATUS_LABEL[row.status]].join(" "));
  const remaining = terms.filter(word => !text.includes(word));
  if (!remaining.length) return [];
  // A query such as “heating hall valve” can narrow by system and one member.
  // Never combine details from two different units into one apparent match.
  const found: Item[] = [];
  function visit(id: string, label: string, data: (string | null | undefined)[], href: string, kind: string) {
    const details = data.filter(Boolean).join(" · ");
    const text = normaliseSearchText(label + " " + details);
    if (remaining.every(word => text.includes(word))) found.push({ id, label, details, href, kind });
  }
  for (const member of row.members) {
    visit(member.assetId, member.assetName, [memberDetails(member), hints.get(member.assetId)],
      `/equipment/${encodeURIComponent(member.assetId)}`, "Equipment");
  }
  for (const run of runs) {
    visit(run.id, run.name, [routeDetails(run)], run.available && run.lifecycle !== "removed"
      ? `/equipment/systems?route=${encodeURIComponent(run.id)}` : `/equipment/systems?system=${encodeURIComponent(row.id)}`, "Route");
  }
  for (const task of care?.tasks ?? []) visit(task.id, task.title, [task.due], `/tasks/${encodeURIComponent(task.id)}`, "Task");
  for (const task of jobs?.tasks ?? []) visit(task.id, task.title, [task.member.assetName, task.detail], `/tasks/${encodeURIComponent(task.id)}`, "Task");
  for (const plan of care?.schedules ?? []) visit(plan.id, plan.title, [plan.recurrence],
    `/plans/${encodeURIComponent(plan.id)}${plan.needsSetup ? "?view=setup" : ""}`, "Plan");
  const href = `/equipment/systems?system=${encodeURIComponent(row.id)}`;
  for (const room of row.declaredLocations) visit(room.id, room.name, [room.parentName], href, "Serves");
  if (row.description) visit(row.id, row.description, [], href, "Description");
  return found.length ? found : null;
}

function plural(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function Care({ row, label, care, jobs }: { row: SystemRow; label: string; care?: SystemWork; jobs?: MemberWork }) {
  const attention = jobs?.tasks.find(task => task.attention);
  const task = attention ?? care?.tasks[0] ?? jobs?.tasks[0];
  const waiting = care?.schedules.find(plan => plan.needsSetup);
  const style = "inline-flex min-h-11 min-w-0 items-center gap-1 text-sm font-medium text-accent-text hover:underline [overflow-wrap:anywhere] sm:min-h-9";
  if (task) return <Link href={`/tasks/${encodeURIComponent(task.id)}`} scroll={false} prefetch={false} className={style}>
    <span><span className="block text-xs text-ink-2">{"due" in task ? task.due : task.detail}</span>{task.title}</span>
  </Link>;
  if (row.status !== "active") return null;
  if (waiting) return <Link href={`/plans/${encodeURIComponent(waiting.id)}?view=setup`} scroll={false} prefetch={false}
    className={style}>Set starting point · {waiting.title}</Link>;
  if (care?.schedules.length) return <Link href={`/equipment/systems?system=${encodeURIComponent(row.id)}`} prefetch={false}
    className={style}>View {plural(care.schedules.length, "plan")}</Link>;
  return <Link href={`/plans/new?system=${encodeURIComponent(row.id)}`} prefetch={false} scroll={false}
    aria-label={`Start a plan for ${label}`} className={style}>
    <CalendarPlus aria-hidden="true" className="size-4 shrink-0" />Start a plan
  </Link>;
}

function Results({ items }: { items: Item[] }) {
  const [expanded, setExpanded] = useState(false);
  return <div className="ml-1 border-l-2 border-accent/30 pl-3 sm:ml-11">
    {items.slice(0, expanded ? items.length : 2).map(item =>
      <Link key={item.kind + item.id} href={item.href as Route} prefetch={false}
        aria-label={`${item.kind} · ${item.label}`} aria-description={item.details || undefined}
        className="flex min-h-11 flex-col justify-center py-1 text-xs [overflow-wrap:anywhere]">
        <span className="text-sm text-accent-text hover:underline">{item.kind} · {item.label}</span>
        {item.details && <span className="text-ink-2">{item.details}</span>}
      </Link>)}
    {items.length > 2 && <Button variant="ghost" size="sm" className="min-h-11 sm:min-h-9"
      onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : `Show ${items.length - 2} more matches`}</Button>}
  </div>;
}

export function SystemIndex({ systems, labels, hints, work, memberWork, routes, edit, setup }: Props) {
  const [query, setQuery] = useState("");
  const ids = JSON.stringify(systems.map(row => row.id));
  const [previous, setPrevious] = useState(ids);
  if (previous !== ids) {
    setPrevious(ids);
    setQuery("");
  }
  const terms = searchTerms(query);
  const items = systems.map(row => {
    const care = work.get(row.id);
    const jobs = memberWork.get(row.id);
    const runs = routes.get(row.id) ?? [];
    const label = labels.get(row.id) ?? row.name;
    const result = matches(row, label, runs, care, jobs, hints, terms);
    const count = (care?.tasks.length ?? 0) + (jobs?.tasks.length ?? 0);
    return { row, label, care, jobs, runs, result, count };
  }).sort((a, b) => Number(a.row.status !== "active") - Number(b.row.status !== "active")
    || Number(!!b.jobs?.attention) - Number(!!a.jobs?.attention) || Number(!!b.count) - Number(!!a.count));
  const visible = items.filter(item => item.result).length;
  return <section aria-label="Saved systems" className="min-w-0 rounded-xl border border-line bg-surface shadow-panel">
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-2 sm:px-4">
      <h2 className="font-semibold text-ink">Saved systems <span className="vh-tnum font-normal text-ink-2" role="status">
        {terms.length ? `${visible} of ${items.length}` : items.length}
      </span></h2>
      {setup && <a href="#organize-house" className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-accent-text hover:underline">
        Group more items<ArrowDown className="size-4" aria-hidden="true" />
      </a>}
    </div>
    <div className="px-3 py-2 sm:px-4">
      <Input type="search" aria-label="Find a system" value={query} icon={<Search aria-hidden="true" className="size-4" />}
        placeholder="System, equipment, room, route or work…" onChange={event => setQuery(event.target.value)}
        className="min-h-11 text-base md:min-h-9 md:text-sm [&::-webkit-search-cancel-button]:hidden"
        trailing={query ? <IconButton icon={<X />} label="Clear system search" onClick={() => setQuery("")} /> : undefined} />
    </div>
    {!visible && <p className="px-4 pb-4 text-sm text-ink-2">No saved systems match. Try a room, a model or part of a name.</p>}
    <ul className="divide-y divide-line">
      {items.map(({ row, label, care, jobs, runs, result, count }) => {
        const Icon = icons[row.kind];
        const active = row.members.filter(member => !member.replaced &&
          (member.status === "installed" || member.status === "planned")).length;
        const old = row.members.length - active;
        const status = [SYSTEM_KIND_LABEL[row.kind] !== row.name && SYSTEM_KIND_LABEL[row.kind],
          row.status !== "active" && SYSTEM_STATUS_LABEL[row.status],
          active && plural(active, "unit"), old && `${old} historical`,
          runs.length && plural(runs.length, "route"), count && `${count} open`,
          jobs?.attention && `${jobs.attention} ${jobs.attention === 1 ? "needs" : "need"} attention`].filter(Boolean).join(" · ");
        // Hide rows in place to keep a paused editor and its original values mounted.
        return <li key={row.id} hidden={!result} className="px-3 py-2 sm:px-4">
          <div className="grid items-center gap-x-3 gap-y-1 md:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)_auto]">
            <Link id={row.id} aria-label={`Open ${label}`} aria-description={status || undefined} prefetch={false}
              href={`/equipment/systems?system=${encodeURIComponent(row.id)}`}
              className="flex min-h-12 min-w-0 items-center gap-2 rounded-md py-1 hover:bg-surface-2">
              <span className={cn("grid size-9 shrink-0 place-items-center rounded-lg",
                row.status === "active" ? "bg-accent-soft text-accent-text" : "bg-surface-2 text-ink-2")}>
                <Icon className="size-5" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <strong className="block text-sm font-semibold text-ink">{label}</strong>
                {status && <span className="block text-xs leading-5 text-ink-2">{status}</span>}
              </span>
              <ChevronRight className="size-4 shrink-0 text-ink-2" aria-hidden="true" />
            </Link>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 pl-11 md:contents">
              <div className="min-w-0"><Care row={row} label={label} care={care} jobs={jobs} /></div>
              {edit(row)}
            </div>
          </div>
          {result && result.length > 0 && <Results key={query} items={result} />}
        </li>;
      })}
    </ul>
  </section>;
}
