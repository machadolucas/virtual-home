"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { HA_LINK_ROLE_LABEL } from "@/features/assets/labels";
import { PowerReadingReview } from "@/features/notifications/PowerReadingReview";
import type { missingConnections } from "@/server/queries/ha/missingConnections";
import { Button } from "@/ui";
import { RepairLinkDialog } from "../../equipment/[assetId]/RepairLinkDialog";

type Units = ReturnType<typeof missingConnections>;

export function ConnectionRepairs({ units, accountId }: { units: Units; accountId: string }) {
  const router = useRouter();
  const [offset, setOffset] = useState(0);
  const [expanded, setExpanded] = useState(false);
  // A refresh after the server saves a repair may remove the current link before
  // its reply arrives. Keep the dialog (and its retry key) until explicitly closed.
  const [snapshot, hold] = useState<Units>();
  const shown = snapshot ?? units;
  const total = shown.reduce((count, row) => count + row.links.length, 0);
  if (!total && !expanded) return null;
  const power = shown.flatMap(unit => unit.links.flatMap(link =>
    link.kind === "entity" && link.role === "power" && link.alertId ? [link.alertId] : []));
  const start = offset >= power.length ? 0 : offset;
  const alerts = power.slice(start, start + 64);
  const only = shown.length === 1;
  return <section aria-label="Missing Home Assistant connections" className="min-w-0 rounded-lg bg-surface-2 px-3 text-sm">
    <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="min-h-11 cursor-pointer py-3 font-medium text-accent-text [overflow-wrap:anywhere]">
        {total ? `Review ${total} missing ${total === 1 ? "connection" : "connections"} on ${only
          ? shown[0]!.label : shown.length + " units"}` : "No missing connections"}
      </summary>
      <div className="max-h-[min(60dvh,32rem)] overflow-y-auto border-t border-line pb-2">
        <PowerReadingReview alertIds={alerts} disabled={false} refresh={() => router.refresh()}>
          {power.length > 64 && <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-ink-2">Power readings {start + 1}–{start + alerts.length} of {power.length}</span>
            <Button className="min-h-11 sm:min-h-9" size="sm" variant="ghost"
              onClick={() => setOffset(start + alerts.length < power.length ? start + alerts.length : 0)}>
              {start + alerts.length < power.length ? "Next readings" : "First readings"}
            </Button>
          </div>}
          <ul className="divide-y divide-line">
            {shown.map(unit => <li key={unit.value} className="pb-2">
              <Link href={`/equipment/${encodeURIComponent(unit.value)}?tab=connections`} prefetch={false} scroll={false}
                className="flex min-h-11 flex-wrap items-center gap-x-2 rounded-sm py-1 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                <span className="font-medium text-accent-text underline underline-offset-4">{unit.label}</span>
                {unit.hint && <span className="text-xs text-ink-2">{unit.hint}</span>}
                <span className="text-xs text-ink-2">{unit.links.length} missing {unit.links.length === 1 ? "connection" : "connections"}</span>
              </Link>
              <ul className="divide-y divide-line rounded-md border border-line bg-paper px-2">
                {unit.links.map(link => <li key={link.id} className="flex items-center gap-2 py-1">
                  <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <p className="font-medium">{HA_LINK_ROLE_LABEL[link.role]}</p>
                    <p className="text-xs leading-5 text-ink-2">{link.previous}</p>
                  </div>
                  <RepairLinkDialog assetId={unit.value} accountId={accountId} linkId={link.id} subject={link.previous}
                    device={link.kind === "device"} onReview={open => hold(open ? shown : undefined)}
                    triggerLabel="Review" triggerName={`Review replacements for ${link.previous} on ${unit.label} ${unit.hint}`} />
                </li>)}
              </ul>
            </li>)}
          </ul>
        </PowerReadingReview>
      </div>
    </details>
  </section>;
}
