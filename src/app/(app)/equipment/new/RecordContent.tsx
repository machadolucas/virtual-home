import Link from "next/link";
import { redirect } from "next/navigation";
import { Radio } from "lucide-react";
import { requireSessionPage } from "@/server/auth/session";
import { PageScroll } from "@/ui/shell";
import { buttonClasses, EmptyState } from "@/ui";
import { RecordSurface } from "@/features/records/RecordSurface";
import { pageContext } from "@/server/queries/settings/household";
import { listLocationOptions } from "@/server/queries/assets/list";
import { listSystems } from "@/server/queries/assets/systems";
import { listAssetOptions } from "@/server/queries/inventory/detail";
import { listPartOptions } from "@/server/queries/inventory/list";
import { SYSTEM_KIND_LABEL } from "@/features/assets/labels";
import { EMPTY_EQUIPMENT, EquipmentForm } from "../EquipmentForm";
import Hub from "../page";
import { equipmentDirectoryHref } from "./links";

/**
 * `/equipment/new` — add a unit by hand.
 *
 * The alternative is importing from Home Assistant, which pre-fills the manufacturer, the model
 * and (through a confirmed area mapping) the room. This page is for everything HA has never heard
 * of: the water shut-off valve, the roof hatch, the car.
 */
export default async function NewEquipmentRecord({ searchParams, intercepted = false }: {
  searchParams: PageProps<"/equipment/new">["searchParams"];
  intercepted?: boolean;
}) {
  const session = await requireSessionPage("/equipment/new");
  const { location: requested } = await searchParams;
  // A repeated query cannot identify a location or share the ordinary creator's parked draft.
  if (Array.isArray(requested)) redirect("/equipment/new?location=");
  const { db } = pageContext();
  const locations = listLocationOptions(db);
  const selected = locations.find(location => location.id === requested);
  const hub = equipmentDirectoryHref(selected?.id);

  const content = requested !== undefined && !selected ? (
    <EmptyState
      title="Location unavailable"
      description="This link does not identify a current location. Start a new record to choose where the equipment is kept."
      actions={
        <Link href="/equipment/new" className={buttonClasses({ variant: "primary" })}>
          Start a new equipment record
        </Link>
      }
    />
  ) : (
    <>
      <Link
        href="/settings/home-assistant#device-import"
        className="inline-flex w-fit items-center gap-2 text-sm text-accent-text underline decoration-line-strong underline-offset-2 hover:decoration-current"
      >
        <Radio aria-hidden="true" className="size-4" />
        Import from Home Assistant
      </Link>
      <EquipmentForm
        initial={EMPTY_EQUIPMENT}
        createAccountId={session.user.id}
        directCreate={!intercepted}
        createLocationId={selected?.id}
        locations={locations.map((location) => ({
          value: location.id,
          label: location.name,
          hint: location.parentName ?? location.kind,
        }))}
        parents={listAssetOptions(db).map((asset) => ({
          value: asset.id,
          label: asset.name,
          hint: asset.locationName ?? undefined,
        }))}
        parts={listPartOptions(db).map((part) => ({
          value: part.id,
          label: part.name,
          hint: part.spec ?? part.unit,
        }))}
        systems={listSystems(db).map((system) => ({
          value: system.id,
          label: system.name,
          hint: SYSTEM_KIND_LABEL[system.kind],
        }))}
      />
    </>
  );
  return (
    <>
      {!intercepted && <Hub searchParams={Promise.resolve(selected ? { location: selected.id } : {})} />}
      <RecordSurface href="/equipment/new" hub={hub} compact intercepted={intercepted}
        title={selected ? `New equipment from ${selected.name}` : "New equipment"}
        queryView={{ name: "location", value: requested ?? null }}>
        <PageScroll>{content}</PageScroll>
      </RecordSurface>
    </>
  );
}
