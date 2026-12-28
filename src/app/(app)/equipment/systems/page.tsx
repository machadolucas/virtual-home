import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, Network } from "lucide-react";
import { requireSessionPage } from "@/server/auth/session";
import { Badge, EmptyState, Panel, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { pageContext } from "@/server/queries/settings/household";
import { listLocationOptions } from "@/server/queries/assets/list";
import { listSystems, systemEquipmentOptions, type SystemMember } from "@/server/queries/assets/systems";
import { ASSET_STATUS_LABEL, CATEGORY_LABEL, SYSTEM_KIND_LABEL, SYSTEM_STATUS_LABEL } from "@/features/assets/labels";
import { DeleteSystemButton, SystemDialog } from "./SystemsEditor";

export const metadata: Metadata = { title: "Systems" };

function equipmentPlace(item: Pick<SystemMember, "locationName" | "mappedKind">) {
  if (item.mappedKind === "floor") return `${item.locationName} (map level only)`;
  if (item.mappedKind === "room") return `${item.locationName} (room from House)`;
  return item.locationName ?? "No location";
}

function memberDetails(member: SystemMember) {
  return [
    member.replaced ? "Replaced" : member.status !== "installed" && ASSET_STATUS_LABEL[member.status],
    equipmentPlace(member),
    member.role,
  ].filter(Boolean).join(" · ");
}

export default async function SystemsPage({
  searchParams,
}: {
  searchParams: Promise<{ system?: string | string[] }>;
}) {
  await requireSessionPage("/equipment/systems");
  const { system: requested } = await searchParams;
  const { db } = pageContext();
  const systems = listSystems(db);
  const focused = requested === undefined ? systems : systems.filter((row) => row.id === requested);
  const assets = systemEquipmentOptions(db).map((unit) => ({
    value: unit.id,
    label: unit.name,
    hint: [
      unit.status === "planned" && ASSET_STATUS_LABEL.planned,
      equipmentPlace(unit),
      [unit.manufacturer, unit.model].filter(Boolean).join(" "),
      CATEGORY_LABEL[unit.category],
    ].filter(Boolean).join(" · "),
  }));
  const current = new Set(assets.map((item) => item.value));
  const locations = listLocationOptions(db).map((place) => ({
    value: place.id,
    label: place.name,
    hint: [place.parentName, place.kind].filter(Boolean).join(" · "),
  }));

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
            {requested === undefined ? (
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
          title={requested === undefined ? "No systems yet" : "System unavailable"}
          description={requested === undefined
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
