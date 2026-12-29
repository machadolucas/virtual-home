"use client";

import { useState, type ComponentProps } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import Link from "next/link";
import type { Route } from "next";
import { ArrowLeft, ChevronRight, Network } from "lucide-react";
import type { EquipmentHouseDestination } from "@/server/queries/equipmentHouse";
import type { MemberWork, SystemWork } from "@/server/queries/maintenance/systemWork";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import { Badge, EmptyState, Panel, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import type { SystemRow } from "@/server/queries/assets/systems";
import { SYSTEM_KIND_LABEL, SYSTEM_STATUS_LABEL } from "@/features/assets/labels";
import { resolveRouteFocus, systemsScope } from "@/features/assets/routeFocus";
import type { PickerOption } from "./SystemPicker";
import { DeleteSystemButton, SystemDialog } from "./SystemsEditor";
import { EquipmentWork, SystemMaintenance } from "./SystemMaintenance";
import { FocusedRoute, SystemRoutes, UnassignedRoutes } from "./SystemRoutes";
import { HouseGroups } from "./HouseGroups";
import { HouseSetup } from "./HouseSetup";
import type { HouseGroupCandidate } from "@/server/queries/assets/houseGroups";
import type { ModelGroup } from "@/server/queries/assets/modelGroups";
import { MemberList, memberDetails } from "./MemberList";

function MembershipSummary({ assets, systems, firstSystem }: {
  assets: PickerOption[];
  systems: SystemRow[];
  firstSystem: boolean;
}) {
  // Start with directory-eligible equipment. Historical units and multiple memberships
  // do not increase the count, and a retired system does not hide a current unit.
  const remaining = new Set(assets.map(asset => asset.value));
  const total = remaining.size;
  for (const system of systems) {
    if (system.status !== "active") continue;
    for (const member of system.members) remaining.delete(member.assetId);
  }
  return (
    <span className="flex flex-wrap items-center gap-x-3">
      {firstSystem
        ? <span>Group equipment to see open work together and schedule maintenance for the whole system.</span>
        : <span>{total - remaining.size} of {total} {total === 1 ? "unit" : "units"} in an active system</span>}
      {remaining.size > 0 && (
        <Link href="/equipment?ungrouped=1"
          className="inline-flex min-h-11 items-center gap-1 font-medium text-accent-text hover:underline sm:min-h-8">
          Review {remaining.size} ungrouped {remaining.size === 1 ? "unit" : "units"}
          <ChevronRight className="size-4" aria-hidden="true" />
        </Link>
      )}
    </span>
  );
}

function SystemSetup({ choices, ...props }: ComponentProps<typeof HouseGroups> & { choices: SystemRoute[] }) {
  // Keep the order for this visit so a refresh cannot move an open review or its return target.
  const [equipmentFirst] = useState(props.firstSystem);
  const equipment = <HouseGroups key="equipment" {...props} />;
  const routes = <UnassignedRoutes key="routes" choices={choices} systems={props.systems}
    accountId={props.accountId} candidates={props.candidates} />;
  return <>
    <HouseSetup choices={choices} candidates={props.candidates} systems={props.systems} accountId={props.accountId} />
    {equipmentFirst ? [equipment, routes] : [routes, equipment]}
  </>;
}

export function SystemsView({ systems, assets, historicalHints, locations, units, places, work, memberWork, routes, accountId, candidates, models }: {
  historicalHints: ReadonlyMap<string, string>;
  models: ModelGroup[];
  accountId: string;
  candidates: HouseGroupCandidate[];
  systems: SystemRow[];
  assets: PickerOption[];
  locations: PickerOption[];
  units: ReadonlyMap<string, EquipmentHouseDestination>;
  places: ReadonlyMap<string, { href: string }>;
  work: ReadonlyMap<string, SystemWork>;
  memberWork: ReadonlyMap<string, MemberWork>;
  routes: ReadonlyMap<string | null, SystemRoute[]>;
}) {
  // The intercepted hub can remain mounted through a query-only navigation.
  // Read its live filter, keeping the previous scope behind an open member record.
  const path = usePathname();
  const search = useSearchParams();
  const requested = systemsScope(search);
  const active = path === "/equipment/systems";
  const [last, setLast] = useState<typeof requested>(active ? requested : {});
  if (active && (requested.routeId !== last.routeId || requested.systemId !== last.systemId)) setLast(requested);
  const overview = last.routeId === undefined && last.systemId === undefined;
  const focus = last.routeId === undefined ? null : resolveRouteFocus(last.routeId, routes, systems);
  const focused = overview ? systems : systems.filter(row => row.id === (focus?.system?.id ?? last.systemId));
  const hints = new Map(historicalHints);
  for (const item of assets) hints.set(item.value, item.hint);
  const activeNames = systems.filter(row => row.status === "active").map(({ id, name, kind }) => ({ id, name, kind }));
  const firstSystem = !activeNames.length && candidates.length > 0;

  return (
    <PageScroll>
      <PageHeader
        eyebrow="Equipment"
        title="Systems"
        description={overview && (assets.length
          ? <MembershipSummary assets={assets} systems={systems} firstSystem={firstSystem} />
          : "Group equipment across rooms and schedule maintenance for the whole system.")}
        actions={
          <>
            <Link href="/equipment" className={`${buttonClasses({ variant: "secondary" })} min-h-11 sm:min-h-9`}>
              <ArrowLeft aria-hidden="true" className="size-4" />
              All equipment
            </Link>
            {overview ? (
              <SystemDialog accountId={accountId} assets={assets} locations={locations} models={models} activeNames={activeNames} />
            ) : (
              <Link href="/equipment/systems" className={`${buttonClasses({ variant: "secondary" })} min-h-11 sm:min-h-9`}>
                All systems
              </Link>
            )}
          </>
        }
      />

      {last.routeId !== undefined && (
        <FocusedRoute key={last.routeId} active={active} focus={focus} choices={routes.get(null) ?? []} systems={systems}
          accountId={accountId} candidates={candidates} />
      )}
      {overview && <SystemSetup choices={routes.get(null) ?? []} firstSystem={firstSystem}
        accountId={accountId} candidates={candidates} systems={systems} assets={assets} locations={locations} />}
      {last.routeId === undefined && focused.length === 0 && (!overview || (!routes.get(null)?.length && !candidates.length)) && (
        <EmptyState
          icon={<Network />}
          title={overview ? "No systems yet" : "System unavailable"}
          description={overview
            ? "Group units such as a ventilation fan and its controls to see their open tasks together. Select them in Equipment and choose Add to system."
            : "This system may have been deleted. Open All systems to see the current list."}
        />
      )}
      {focused.map((system) => {
        const memberAssetIds = system.members.map((member) => member.assetId);
        const activity = work.get(system.id) ?? { tasks: [], schedules: [] };
        const equipmentWork = memberWork.get(system.id);
        const linked = routes.get(system.id) ?? [];
        const historical = system.members.filter((member) => historicalHints.has(member.assetId)).map((member) => ({
          value: member.assetId,
          label: member.assetName,
          hint: [memberDetails(member), hints.get(member.assetId)].filter(Boolean).join(" · "),
        }));
        const activeCount = memberAssetIds.length - historical.length;
        return (
          <Panel
            key={system.id}
            title={
              <span className="flex flex-wrap items-center gap-2 whitespace-normal [overflow-wrap:anywhere]">
                <span id={system.id} tabIndex={-1}>{system.name}</span>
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
                  accountId={accountId}
                  activeNames={activeNames}
                  models={models}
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
                {overview && (
                  <Link href={`/equipment/systems?system=${encodeURIComponent(system.id)}`}
                    aria-label={`Open ${system.name}`} className={`${buttonClasses({ variant: "secondary", size: "sm" })} min-h-11 sm:min-h-8`}>
                    Open <ChevronRight className="size-4" aria-hidden="true" />
                  </Link>
                )}
              </>
            }
            footer={!overview && (
              <div className="flex justify-end">
                <DeleteSystemButton systemId={system.id} systemName={system.name} accountId={accountId}
                  updatedAtMs={system.updatedAtMs} memberAssetIds={memberAssetIds}
                  locationIds={system.declaredLocations.map(row => row.id)} />
              </div>
            )}
          >
            {!overview && <SystemMaintenance systemId={system.id} active={system.status === "active"} work={activity} />}
            {!overview && equipmentWork && <EquipmentWork work={equipmentWork} />}
            <dl className="grid gap-3 border-b border-line pb-3 text-sm [overflow-wrap:anywhere] sm:grid-cols-2">
              <div>
                <dt className="text-xs font-medium text-ink-3">Serves</dt>
                <dd className="mt-1 text-ink-2">
                  {system.declaredLocations.length === 0 ? "Coverage not specified" : system.declaredLocations.map((location, i) => {
                    const destination = places.get(location.id);
                    const label = [location.parentName, location.name].filter(Boolean).join(" · ");
                    return <span key={location.id}>
                      {i > 0 && ", "}
                      {!overview && destination ? (
                        <Link href={destination.href as Route} prefetch={false} title="Show in House"
                          className="text-accent-text underline decoration-line-strong underline-offset-2">{label}</Link>
                      ) : label}
                    </span>;
                  })}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-ink-3">Equipment locations</dt>
                <dd className="mt-1 text-ink-2">
                  {system.memberLocationNames.join(", ") || "No confirmed location"}
                </dd>
              </div>
            </dl>
            {!overview && <SystemRoutes accountId={accountId} system={system} linked={linked}
              destinations={last.routeId === undefined ? systems : undefined} available={routes.get(null) ?? []} />}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-3">
              <h3 className="font-medium">Equipment ({memberAssetIds.length})</h3>
              {!overview && system.status === "active" && activeCount > 0 && (
                <Link href={`/equipment?system=${encodeURIComponent(system.id)}`}
                  className={`${buttonClasses({ variant: "secondary", size: "sm" })} min-h-11 sm:min-h-8`}>
                  View active equipment ({activeCount}) <ChevronRight className="size-4" aria-hidden="true" />
                </Link>
              )}
              {overview && linked.length > 0 && <span>{linked.length} linked {linked.length === 1 ? "route" : "routes"}</span>}
              {overview && (activity.tasks.length > 0 || activity.schedules.length > 0) && (
                <span>Whole system · {activity.tasks.length} open · {activity.schedules.length} {activity.schedules.length === 1 ? "schedule" : "schedules"}</span>
              )}
              {overview && equipmentWork && <EquipmentWork work={equipmentWork} overview />}
            </div>
            {!overview && <HouseGroups key={system.id} accountId={accountId} candidates={candidates}
              systems={systems} destination={system} />}
            <MemberList system={system} overview={overview} units={units} hints={hints} />
          </Panel>
        );
      })}
    </PageScroll>
  );
}
