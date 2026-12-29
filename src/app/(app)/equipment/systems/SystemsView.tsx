"use client";

import { useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import Link from "next/link";
import type { Route } from "next";
import { ArrowLeft, ChevronRight, MapPin, Network } from "lucide-react";
import type { EquipmentHouseDestination } from "@/server/queries/equipmentHouse";
import type { MemberWork, SystemWork } from "@/server/queries/maintenance/systemWork";
import type { SystemRoute } from "@/server/queries/assets/systemRoutes";
import { Badge, EmptyState, Panel, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import type { SystemMember, SystemRow } from "@/server/queries/assets/systems";
import { ASSET_STATUS_LABEL, SYSTEM_KIND_LABEL, SYSTEM_STATUS_LABEL } from "@/features/assets/labels";
import { resolveRouteFocus, systemsScope } from "@/features/assets/routeFocus";
import type { PickerOption } from "./SystemPicker";
import { DeleteSystemButton, SystemDialog } from "./SystemsEditor";
import { equipmentPlace } from "./place";
import { EquipmentWork, SystemMaintenance } from "./SystemMaintenance";
import { FocusedRoute, SystemRoutes, UnassignedRoutes } from "./SystemRoutes";
import { HouseGroups } from "./HouseGroups";
import type { HouseGroupCandidate } from "@/server/queries/assets/houseGroups";
import type { ModelGroup } from "@/server/queries/assets/modelGroups";

function memberDetails(member: SystemMember) {
  return [
    member.replaced ? "Replaced" : member.status !== "installed" && ASSET_STATUS_LABEL[member.status],
    equipmentPlace(member),
    member.role,
  ].filter(Boolean).join(" · ");
}

export function SystemsView({ systems, assets, locations, units, places, work, memberWork, routes, accountId, candidates, models }: {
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
  const current = new Set(assets.map((item) => item.value));

  return (
    <PageScroll>
      <PageHeader
        eyebrow="Equipment"
        title="Systems"
        description={overview ? "Group equipment across rooms and schedule maintenance for the whole system." : undefined}
        actions={
          <>
            <Link href="/equipment" className={`${buttonClasses({ variant: "secondary" })} min-h-11 sm:min-h-9`}>
              <ArrowLeft aria-hidden="true" className="size-4" />
              All equipment
            </Link>
            {overview ? (
              <SystemDialog assets={assets} locations={locations} models={models} />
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
      {overview && <HouseGroups accountId={accountId} candidates={candidates} systems={systems}
        assets={assets} locations={locations} />}
      {overview && <UnassignedRoutes choices={routes.get(null) ?? []} systems={systems} accountId={accountId} candidates={candidates} />}
      {last.routeId === undefined && focused.length === 0 && (!overview || (!routes.get(null)?.length && !candidates.length)) && (
        <EmptyState
          icon={<Network />}
          title={overview ? "No systems yet" : "System unavailable"}
          description={overview
            ? "Start with a group like heating or ventilation. You can also select several records in Equipment and choose Add to system."
            : "This system may have been deleted. Open All systems to see the current list."}
        />
      )}
      {focused.map((system) => {
        const memberAssetIds = system.members.map((member) => member.assetId);
        const activity = work.get(system.id) ?? { tasks: [], schedules: [] };
        const equipmentWork = memberWork.get(system.id);
        const linked = routes.get(system.id) ?? [];
        const historical = system.members.filter((member) => !current.has(member.assetId)).map((member) => ({
          value: member.assetId,
          label: member.assetName,
          hint: memberDetails(member),
        }));
        const activeCount = memberAssetIds.length - historical.length;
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
                <DeleteSystemButton systemId={system.id} systemName={system.name} memberCount={memberAssetIds.length} />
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
                    return <span key={location.id}>
                      {i > 0 && ", "}
                      {!overview && destination ? (
                        <Link href={destination.href as Route} prefetch={false} title="Show in House"
                          className="text-accent-text underline decoration-line-strong underline-offset-2">{location.name}</Link>
                      ) : location.name}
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
            {!overview && <SystemRoutes system={system} linked={linked} available={routes.get(null) ?? []} />}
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
            {memberAssetIds.length === 0 ? (
              <p className="mt-1 text-sm text-ink-2">Edit this system to add equipment.</p>
            ) : (
              <ul className="mt-1 grid list-none gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
                {(overview ? system.members.slice(0, 3) : system.members).map((member) => {
                  const unit = !overview && units.get(member.assetId);
                  return <li key={member.assetId} className="flex min-w-0 items-center gap-1">
                    <Link
                      href={`/equipment/${member.assetId}`}
                      prefetch={false}
                      className="min-w-0 flex-1 rounded-md py-2 text-sm text-accent-text [overflow-wrap:anywhere] hover:bg-surface-2"
                    >
                      <span className="underline decoration-line-strong underline-offset-2">{member.assetName}</span>
                      <span className="block text-xs leading-5 text-ink-3">{memberDetails(member)}</span>
                    </Link>
                    {unit && <Link href={unit.href as Route} prefetch={false} title={unit.label}
                      aria-label={`${unit.label} for ${member.assetName}`}
                      className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-accent-text hover:bg-surface-2">
                      <MapPin aria-hidden="true" className="size-4" />
                      {unit.selection.kind === "equipment" ? "Locate" : "Room"}
                    </Link>}
                  </li>;
                })}
                {overview && memberAssetIds.length > 3 && (
                  <li className="col-span-full">
                    <Link href={`/equipment/systems?system=${encodeURIComponent(system.id)}`}
                      className="inline-flex min-h-11 items-center text-sm text-accent-text hover:underline">
                      Show all {memberAssetIds.length} equipment records
                    </Link>
                  </li>
                )}
              </ul>
            )}
          </Panel>
        );
      })}
    </PageScroll>
  );
}
