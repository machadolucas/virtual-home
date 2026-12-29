"use client";

import { useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { Button, Dialog, Input } from "@/ui";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { useAction } from "@/features/settings/actionClient";
import { changeSystemRoutes } from "@/server/actions/assets/systemRoutes";
import type { SystemKind } from "@/db/schema";
import { SYMBOL_LABEL } from "@/house/model/placementSymbols";
import type { HouseGroupCandidate } from "@/server/queries/assets/houseGroups";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import { SystemSaveGuard, systemSessionMessages } from "./SystemSaveGuard";

export type RouteSetup = {
  accountId: string;
  groups: { name: string; kind: SystemKind; rows: SystemRoute[]; equipment: HouseGroupCandidate[] }[];
};

function units(count: number) {
  return `${count} ${count === 1 ? "unit" : "units"}`;
}

function RouteChoices({ name, available, excluded, selectedCount, skipped, describe, onChange }: {
  name: string;
  available: SystemRoute[];
  excluded: ReadonlySet<string>;
  selectedCount: number;
  skipped: boolean;
  describe: (row: SystemRoute) => string;
  onChange: (ids: string[], include: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const terms = searchTerms(query);
  const matches = open ? available.map(row => ({ row, detail: describe(row) }))
    .filter(({ row, detail }) => matchesSearchTerms(terms, [row.name, detail])) : [];
  const included = matches.filter(({ row }) => !excluded.has(row.id)).length;
  const outside = selectedCount - included;
  const selectionLabel = skipped ? "checked" : "selected";
  function changeMatches(include: boolean) {
    onChange(matches.map(({ row }) => row.id), include);
  }
  return (
    <details className="sm:pl-7" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="min-h-11 cursor-pointer py-3 text-sm text-accent-text">
        Review {available.length} {available.length === 1 ? "route" : "routes"} in {name}
      </summary>
      {open && <div className="space-y-2 pb-2">
        {skipped && <p className="text-xs text-ink-2">Check {name} to use these choices.</p>}
        {(available.length > 1 || query) && <>
          <Input type="search" aria-label={`Find ${name} routes`} placeholder="Name, Ref, room or endpoint"
            className="min-h-11 sm:min-h-9" value={query} onChange={event => setQuery(event.target.value)} />
          <div className="flex flex-wrap items-center justify-between gap-1">
            <p aria-live="polite" aria-atomic="true" className="text-xs leading-5 text-ink-2">
              {matches.length ? `${matches.length} shown · ${included} ${selectionLabel}` : "No matching routes."}
              {outside > 0 && <span className="block font-medium text-ink">{outside} {selectionLabel} outside this search</span>}
            </p>
            {matches.length ? <div className="flex flex-wrap gap-1">
              <Button size="sm" className="min-h-11 sm:min-h-9" disabled={!included}
                onClick={() => changeMatches(false)}>{terms.length ? "Leave out matches" : "Leave out all"}</Button>
              <Button size="sm" className="min-h-11 sm:min-h-9" disabled={included === matches.length}
                onClick={() => changeMatches(true)}>{terms.length ? "Include matches" : "Include all"}</Button>
            </div> : <Button size="sm" className="min-h-11 sm:min-h-9" onClick={() => setQuery("")}>Clear search</Button>}
          </div>
        </>}
        {!!matches.length && <ul key={query} aria-label={`${name} routes`}
          className="max-h-56 divide-y divide-line overflow-y-auto rounded-md border border-line">
          {matches.map(({ row, detail }) => (
            <li key={row.id}>
              <label className="flex min-h-11 cursor-pointer items-start gap-2 p-2 text-sm hover:bg-surface-2 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-ring">
                <input type="checkbox" className="mt-1 size-4 shrink-0 accent-accent" checked={!excluded.has(row.id)}
                  onChange={event => onChange([row.id], event.target.checked)} />
                <span className="min-w-0 [overflow-wrap:anywhere]">{row.name}
                  <span className="block text-xs leading-5 text-ink-2">{detail}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>}
      </div>}
    </details>
  );
}

/** A single reviewed snapshot supplies the counts, the route list and the entire write.
 * New routes that appear during review cannot silently join a group. */
export function RouteSetupDialog({ draft, opener, close, describe }: {
  draft: RouteSetup; opener: RefObject<HTMLElement | null>; close: () => void;
  describe: (row: SystemRoute) => string;
}) {
  const router = useRouter();
  const [skip, setSkip] = useState<string[]>([]);
  const [includePlans, setIncludePlans] = useState(true);
  const [picked, setPicked] = useState<string[]>([]);
  // Pausing a type or hiding plans must not reset individual choices.
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set<string>());
  const groups = draft.groups.map(group => {
    const available = includePlans ? group.rows : group.rows.filter(row => row.lifecycle === "installed");
    const rows = available.filter(row => !excluded.has(row.id));
    const skipped = skip.includes(group.name);
    const checked = rows.length > 0 && !skipped;
    const members = checked ? group.equipment.filter(row => picked.includes(row.id)) : [];
    const planned = rows.filter(row => row.lifecycle === "planned").length;
    return { ...group, available, rows, skipped, checked, members, planned, hiddenPlans: group.rows.length - available.length };
  });
  const selected = groups.filter(group => group.checked);
  const rows = selected.flatMap(group => group.rows);
  const equipment = selected.flatMap(group => group.members.map(({ id, reviewHash }) => ({
    kind: group.kind, assetId: id, reviewHash,
  })));
  const planned = rows.filter(row => row.lifecycle === "planned").length;
  const count = `${selected.length} ${selected.length === 1 ? "system" : "systems"}`;
  const call = useAction(changeSystemRoutes, {
    keepUnconfirmedOn: ["account_changed", "unauthorized"],
    messages: {
      ...systemSessionMessages,
      system_setup_conflict: "A system with this name or type was added. Refresh and review the remaining groups.",
      system_routes_changed: "A route changed during review. Refresh and review the remaining groups.",
      house_group_changed: "Equipment changed during review. Close and reopen the review to see the latest choices.",
    },
    successTitle: "Systems created",
    successDescription: result => `${result.changedCount} ${result.changedCount === 1 ? "route linked" : "routes linked"}` +
      (result.addedCount ? ` · ${units(result.addedCount)} added` : ""),
    showErrorToast: false,
    onSuccess: () => { close(); router.refresh(); },
  });
  function changeRoutes(ids: string[], include: boolean) {
    call.reset();
    setExcluded(previous => {
      const next = new Set(previous);
      for (const id of ids) {
        if (include) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }
  function cancel() {
    if (call.pending || (call.unconfirmed && !window.confirm("The systems may have been saved. Leave without confirming?"))) return;
    close();
    if (call.error) router.refresh();
  }
  return <>
    <SystemSaveGuard active={call.unconfirmed} />
    <Dialog open size="lg" returnFocusRef={opener} onOpenChange={next => { if (!next) cancel(); }}
      title="Create systems from routes"
      description="One system per checked type. Drawings and room coverage stay unchanged."
      footer={<>
        {call.error && <p role="alert" className="w-full text-overdue">{call.error}</p>}
        <p role="status" aria-atomic="true" className="mr-auto w-full text-xs leading-5 text-ink-2 sm:w-auto">
          <span className="sr-only">{count} · </span>
          <strong className="font-semibold text-ink">{rows.length} {rows.length === 1 ? "route" : "routes"}</strong>
          {" · "}<span className="whitespace-nowrap">{rows.length - planned} installed</span>
          {" · "}<span className="whitespace-nowrap">{planned} planned</span>
          {equipment.length > 0 && <span className="whitespace-nowrap"> · {units(equipment.length)}</span>}
        </p>
        <Button variant="ghost" className="min-h-11 sm:min-h-9" disabled={call.pending} onClick={cancel}>Cancel</Button>
        <Button variant="primary" className="min-h-11 sm:min-h-9" loading={call.pending} disabled={!rows.length} onClick={() => call.run({
          operation: "setup", expectedAccountId: draft.accountId, idempotencyKey: call.idempotencyKey,
          routes: rows.map(({ id, modelRevisionId, updatedAtMs, medium, lifecycle }) =>
            ({ id, modelRevisionId, updatedAtMs, medium, lifecycle })),
          ...(equipment.length ? { equipment } : {}),
        })}>{call.unconfirmed ? "Confirm save" : `Create ${count}`}</Button>
      </>}>
      <fieldset disabled={call.pending || call.unconfirmed} className="min-w-0 space-y-3">
        {draft.groups.some(group => group.rows.some(row => row.lifecycle === "planned")) && <label className="flex min-h-11 items-center gap-2">
          <input type="checkbox" className="size-4" checked={includePlans}
            onChange={event => { call.reset(); setIncludePlans(event.target.checked); }} />
          Include planned routes
        </label>}
        <div className="divide-y divide-line border-y border-line">
          {groups.map(group => <div key={group.name} className="py-2">
            <label className="flex min-h-11 cursor-pointer items-center gap-3">
              <input aria-label={group.name} type="checkbox" className="size-4 shrink-0" disabled={!group.rows.length}
                checked={group.checked} onChange={() => {
                  call.reset();
                  setSkip(group.checked ? [...skip, group.name] : skip.filter(name => name !== group.name));
                }} />
              <span className="flex flex-1 flex-wrap items-baseline justify-between gap-x-3">
                <strong className="font-medium">{group.name}</strong>
                <span className="text-xs text-ink-2">
                  {!group.available.length ? `${group.hiddenPlans} planned excluded` : group.skipped ? "Skipped" :
                    !group.rows.length ? "No routes selected" : <>
                      {group.rows.length < group.available.length && `${group.rows.length} of ${group.available.length} selected · `}
                      {group.rows.length - group.planned} installed{group.planned > 0 && ` · ${group.planned} planned`}
                      {group.hiddenPlans > 0 && ` · ${group.hiddenPlans} planned excluded`}
                    </>}
                  {group.members.length > 0 && ` · ${units(group.members.length)}`}</span>
              </span>
            </label>
            {!!group.available.length && <RouteChoices name={group.name} available={group.available} skipped={group.skipped}
              selectedCount={group.rows.length} excluded={excluded} describe={describe} onChange={changeRoutes} />}
            {group.checked && group.equipment.length > 0 && (
              <fieldset aria-label={`${group.name} equipment`} className="ml-7 min-w-0">
                <legend className="text-xs font-medium text-ink-2">Include equipment from House (optional)</legend>
                {group.equipment.map(row => (
                  <label key={row.id} className="flex min-h-11 cursor-pointer items-start gap-2 py-1 text-sm">
                    <input type="checkbox" className="mt-1 size-4 shrink-0" checked={picked.includes(row.id)}
                      onChange={event => {
                        call.reset();
                        setPicked(event.target.checked ? [...picked, row.id] : picked.filter(id => id !== row.id));
                      }} />
                    <span className="min-w-0 [overflow-wrap:anywhere]">{row.name}
                      <span className="block text-xs leading-5 text-ink-2">
                        {[row.locationPath, SYMBOL_LABEL[row.houseSymbol], row.reference].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
          </div>)}
        </div>
        <p className="text-xs text-ink-2">For a different name or more equipment, choose that type separately.</p>
      </fieldset>
    </Dialog>
  </>;
}
