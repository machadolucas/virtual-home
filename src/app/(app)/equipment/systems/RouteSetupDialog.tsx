"use client";

import { useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { Button, Dialog } from "@/ui";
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
  const groups = draft.groups.map(group => {
    const installed = group.rows.filter(row => row.lifecycle === "installed");
    const rows = includePlans ? group.rows : installed;
    const checked = rows.length > 0 && !skip.includes(group.name);
    const members = checked ? group.equipment.filter(row => picked.includes(row.id)) : [];
    return { ...group, installed: installed.length, planned: group.rows.length - installed.length,
      rows, checked, members };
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
        <Button variant="ghost" disabled={call.pending} onClick={cancel}>Cancel</Button>
        <Button variant="primary" loading={call.pending} disabled={!rows.length} onClick={() => call.run({
          operation: "setup", expectedAccountId: draft.accountId, idempotencyKey: call.idempotencyKey,
          routes: rows.map(({ id, modelRevisionId, updatedAtMs, medium, lifecycle }) =>
            ({ id, modelRevisionId, updatedAtMs, medium, lifecycle })),
          ...(equipment.length ? { equipment } : {}),
        })}>{call.unconfirmed ? "Confirm save" : `Create ${count}`}</Button>
      </>}>
      <fieldset disabled={call.pending || call.unconfirmed} className="min-w-0 space-y-3">
        {groups.some(group => group.planned) && <label className="flex min-h-11 items-center gap-2">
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
                <span className="text-xs text-ink-2">{group.installed} installed{group.planned > 0 &&
                  ` · ${group.planned} planned${includePlans ? "" : " excluded"}`}
                  {group.members.length > 0 && ` · ${units(group.members.length)}`}</span>
              </span>
            </label>
            {!!group.rows.length && <details className="pl-7">
              <summary className="cursor-pointer py-2 text-sm text-accent-text">
                Review {group.rows.length} {group.rows.length === 1 ? "route" : "routes"} in {group.name}
              </summary>
              <ul tabIndex={0} aria-label={`${group.name} routes`}
                className="max-h-48 divide-y divide-line overflow-y-auto rounded-md border border-line [overflow-wrap:anywhere]">
                {group.rows.map(row => <li key={row.id} className="p-2">
                  {row.name}<span className="block text-xs text-ink-2">{describe(row)}</span>
                </li>)}
              </ul>
            </details>}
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
        <p role="status" className="text-sm font-medium">{count} · {rows.length - planned} installed · {planned} planned
          {equipment.length > 0 && ` · ${units(equipment.length)}`}</p>
        <p className="text-xs text-ink-2">For a different name, individual routes or more equipment, cancel and choose that type separately.</p>
      </fieldset>
    </Dialog>
  </>;
}
