"use client";

import { useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Network } from "lucide-react";
import { Badge, EmptyState, Panel, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import type { SystemMember, SystemRow } from "@/server/queries/assets/systems";
import { ASSET_STATUS_LABEL, SYSTEM_KIND_LABEL, SYSTEM_STATUS_LABEL } from "@/features/assets/labels";
import type { PickerOption } from "./SystemPicker";
import { DeleteSystemButton, SystemDialog } from "./SystemsEditor";
import { equipmentPlace } from "./place";

function memberDetails(member: SystemMember) {
  return [
    member.replaced ? "Replaced" : member.status !== "installed" && ASSET_STATUS_LABEL[member.status],
    equipmentPlace(member),
    member.role,
  ].filter(Boolean).join(" · ");
}

export function SystemsView({ systems, assets, locations }: {
  systems: SystemRow[];
  assets: PickerOption[];
  locations: PickerOption[];
}) {
  // The intercepted hub can remain mounted through a query-only navigation.
  // Read its live filter, keeping the previous scope behind an open member record.
  const path = usePathname();
  const search = useSearchParams();
  const values = search.getAll("system");
  const requested = values.length > 1 ? "" : values[0];
  const [last, setLast] = useState(requested);
  if (path === "/equipment/systems" && requested !== last) setLast(requested);
  const focused = last === undefined ? systems : systems.filter((row) => row.id === last);
  const current = new Set(assets.map((item) => item.value));

  return (
    <PageScroll>
      <PageHeader
        eyebrow="Equipment"
        title="Systems"
        description="Group equipment across rooms and schedule maintenance for the whole system."
        actions={
          <>
            <Link href="/equipment" className={buttonClasses({ variant: "secondary" })}>
              <ArrowLeft aria-hidden="true" className="size-4" />
              All equipment
            </Link>
            {last === undefined ? (
              <SystemDialog assets={assets} locations={locations} />
            ) : (
              <Link href="/equipment/systems" className={buttonClasses({ variant: "secondary" })}>
                All systems
              </Link>
            )}
          </>
        }
      />

      {focused.length === 0 && (
        <EmptyState
          icon={<Network />}
          title={last === undefined ? "No systems yet" : "System unavailable"}
          description={last === undefined
            ? "Start with a group like heating or ventilation. You can also select several records in Equipment and choose Add to system."
            : "This system may have been deleted. Open All systems to see the current list."}
        />
      )}
      {focused.map((system) => {
        const memberAssetIds = system.members.map((member) => member.assetId);
        const historical = system.members.filter((member) => !current.has(member.assetId)).map((member) => ({
          value: member.assetId,
          label: member.assetName,
          hint: memberDetails(member),
        }));
        return (
          <Panel
            key={system.id}
            title={
              <span className="flex flex-wrap items-center gap-2 whitespace-normal [overflow-wrap:anywhere]">
                <span id={system.id}>{system.name}</span>
                <Badge tone="neutral" size="sm">{SYSTEM_KIND_LABEL[system.kind]}</Badge>
                {system.status !== "active" && (
                  <Badge tone="neutral" size="sm">{SYSTEM_STATUS_LABEL[system.status]}</Badge>
                )}
              </span>
            }
            subtitle={system.description && <span className="[overflow-wrap:anywhere]">{system.description}</span>}
            actions={
              <>
                <SystemDialog
                  assets={historical.length ? [...historical, ...assets] : assets}
                  locations={locations}
                  initial={{
                    systemId: system.id,
                    expected: { updatedAtMs: system.updatedAtMs, memberAssetIds },
                    name: system.name,
                    kind: system.kind,
                    status: system.status,
                    description: system.description ?? "",
                    memberAssetIds,
                    locationIds: system.declaredLocations.map((location) => location.id),
                  }}
                />
                <DeleteSystemButton systemId={system.id} systemName={system.name} memberCount={memberAssetIds.length} />
              </>
            }
          >
            <dl className="grid gap-3 border-b border-line pb-3 text-sm [overflow-wrap:anywhere] sm:grid-cols-2">
              <div>
                <dt className="text-xs font-medium text-ink-3">Serves</dt>
                <dd className="mt-1 text-ink-2">
                  {system.declaredLocations.map((location) => location.name).join(", ") || "Coverage not specified"}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-ink-3">Equipment locations</dt>
                <dd className="mt-1 text-ink-2">
                  {system.memberLocationNames.join(", ") || "No confirmed location"}
                </dd>
              </div>
            </dl>
            <h3 className="mt-3 text-xs font-medium text-ink-3">Equipment ({memberAssetIds.length})</h3>
            {memberAssetIds.length === 0 ? (
              <p className="mt-1 text-sm text-ink-2">Edit this system to add equipment.</p>
            ) : (
              <ul className="mt-1 grid list-none gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
                {system.members.map((member) => (
                  <li key={member.assetId} className="min-w-0">
                    <Link
                      href={`/equipment/${member.assetId}`}
                      className="block rounded-md py-2 text-sm text-accent-text [overflow-wrap:anywhere] hover:bg-surface-2"
                    >
                      <span className="underline decoration-line-strong underline-offset-2">{member.assetName}</span>
                      <span className="block text-xs leading-5 text-ink-3">{memberDetails(member)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        );
      })}
    </PageScroll>
  );
}
