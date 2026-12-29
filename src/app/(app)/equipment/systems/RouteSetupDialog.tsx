"use client";

import { useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { Button, Dialog } from "@/ui";
import { useAction } from "@/features/settings/actionClient";
import { changeSystemRoutes } from "@/server/actions/assets/systemRoutes";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import { SystemSaveGuard, systemSessionMessages } from "./SystemSaveGuard";

export type RouteSetup = {
  accountId: string;
  groups: { name: string; rows: SystemRoute[] }[];
};

/** A single reviewed snapshot supplies the counts, the route list and the entire write.
 * New routes that appear during review cannot silently join a group. */
export function RouteSetupDialog({ draft, opener, close, describe }: {
  draft: RouteSetup; opener: RefObject<HTMLElement | null>; close: () => void;
  describe: (row: SystemRoute) => string;
}) {
  const router = useRouter();
  const [skip, setSkip] = useState<string[]>([]);
  const [includePlans, setIncludePlans] = useState(true);
  const groups = draft.groups.map(group => {
    const installed = group.rows.filter(row => row.lifecycle === "installed");
    const rows = includePlans ? group.rows : installed;
    return { name: group.name, installed: installed.length, planned: group.rows.length - installed.length,
      rows, checked: rows.length > 0 && !skip.includes(group.name) };
  });
  const selected = groups.filter(group => group.checked);
  const rows = selected.flatMap(group => group.rows);
  const planned = rows.filter(row => row.lifecycle === "planned").length;
  const count = `${selected.length} ${selected.length === 1 ? "system" : "systems"}`;
  const call = useAction(changeSystemRoutes, {
    keepUnconfirmedOn: ["account_changed", "unauthorized"],
    messages: {
      ...systemSessionMessages,
      system_setup_conflict: "A system with this name or type was added. Refresh and review the remaining groups.",
      system_routes_changed: "A route changed during review. Refresh and review the remaining groups.",
    },
    successTitle: "Systems created",
    successDescription: result => `${result.changedCount} ${result.changedCount === 1 ? "route linked" : "routes linked"}`,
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
      description="One new system per checked type. Drawings, equipment and room coverage stay unchanged."
      footer={<>
        {call.error && <p role="alert" className="w-full text-overdue">{call.error}</p>}
        <Button variant="ghost" disabled={call.pending} onClick={cancel}>Cancel</Button>
        <Button variant="primary" loading={call.pending} disabled={!rows.length} onClick={() => call.run({
          operation: "setup", expectedAccountId: draft.accountId, idempotencyKey: call.idempotencyKey,
          routes: rows.map(({ id, modelRevisionId, updatedAtMs, medium, lifecycle }) =>
            ({ id, modelRevisionId, updatedAtMs, medium, lifecycle })),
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
                  ` · ${group.planned} planned${includePlans ? "" : " excluded"}`}</span>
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
          </div>)}
        </div>
        <p role="status" className="text-sm font-medium">{count} · {rows.length - planned} installed · {planned} planned</p>
        <p className="text-xs text-ink-2">For a different name, individual routes or equipment, cancel and choose that type separately.</p>
      </fieldset>
    </Dialog>
  </>;
}
