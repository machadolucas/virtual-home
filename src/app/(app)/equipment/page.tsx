import type { Metadata } from "next";
import Link from "next/link";
import { Plus, Radio, Trash2, Wrench } from "lucide-react";
import { requireSessionPage } from "@/server/auth/session";
import { EmptyState, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { pageContext } from "@/server/queries/settings/household";
import { listEquipment } from "@/server/queries/assets/list";
import { listSystemChoices } from "@/server/queries/assets/systemChoices";
import { readModelGroups } from "@/server/queries/assets/modelGroups";
import { listTrashEquipment } from "@/server/queries/assets/trash";
import { equipmentLocationScope } from "@/server/queries/houseLocations";
import { OpenCreatedEquipment } from "./OpenCreatedEquipment";
import { equipmentImportHref } from "./new/links";
import { EquipmentList } from "./EquipmentList";

export const metadata: Metadata = { title: "Equipment" };

/**
 * `/equipment` — every piece of equipment, grouped by where it is.
 *
 * The battery column is the reason this page is careful: it shows a percentage only when there is
 * a reading recent enough to believe. No reading is "Battery unknown", an old one is "Last read
 * 40 %", and **neither is ever 0 %** (AGENTS.md rule 8). A smoke alarm we know nothing about needs
 * a different reaction from one with a flat battery.
 */
export default async function EquipmentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSessionPage("/equipment");
  const params = await searchParams;
  const trash = params.view === "trash";
  const placeId = Array.isArray(params.location) ? "" : params.location;
  const { db, household, nowMs, today } = pageContext();
  const scope = placeId ? equipmentLocationScope(db, placeId) : null;
  const options = {
    nowMs,
    today,
    batteryThresholdPct: household.batteryThresholdPct,
    batteryStaleHours: household.batteryStaleHours,
    locationIds: placeId !== undefined ? [...(scope?.ids ?? [])] : undefined,
    buildingScope: scope?.kind === "building",
  };
  const trashResult = trash ? listTrashEquipment(db, options) : null;
  const { groups, total } = trashResult ?? listEquipment(db, options);

  const emptyDirectory = !trash && placeId === undefined && total === 0;
  const addEquipment = (
    <Link href="/equipment/new" className={buttonClasses({ variant: "primary" })}>
      <Plus aria-hidden="true" className="size-4" />
      Add equipment
    </Link>
  );
  const importEquipment = (
    <Link href={equipmentImportHref(scope ? placeId : undefined)} className={buttonClasses({ variant: "secondary" })}>
      <Radio aria-hidden="true" className="size-4" />
      Import from Home Assistant
    </Link>
  );
  const directoryTools = (
    <>
      <Link href="/equipment/systems" className={buttonClasses({ variant: "secondary" })}>
        Systems
      </Link>
      <Link
        href="/equipment?view=trash"
        className={buttonClasses({ variant: "secondary" })}
      >
        <Trash2 aria-hidden="true" className="size-4" />
        Trash
      </Link>
      {importEquipment}
    </>
  );

  return (
    <PageScroll>
      <OpenCreatedEquipment />
      <PageHeader
        eyebrow="House"
        title={scope ? `${trash ? "Equipment trash" : "Equipment"} in ${scope.name}` : trash ? "Equipment trash" : "Equipment"}
        description={
          placeId !== undefined || emptyDirectory ? undefined : trash
            ? "Out-of-service records. Unused records can be permanently deleted; anything tied to history or another part of the house is kept."
            : <span className="max-sm:sr-only">Find equipment by room to see its readings, manuals and maintenance.</span>
        }
        actions={
          placeId !== undefined ? (
            <>
              {scope && !trash && (
                <Link href={`/equipment/new?location=${encodeURIComponent(placeId)}`}
                  className={`${buttonClasses({ variant: "primary" })} min-h-9 max-w-full h-auto! py-1.5`}>
                  <Plus aria-hidden="true" className="size-4 shrink-0" />
                  <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">Add equipment in {scope.name}</span>
                </Link>
              )}
              {scope && !trash && importEquipment}
              <Link href="/equipment" className={buttonClasses({ variant: "secondary" })}>All equipment</Link>
            </>
          ) : trash ? (
            <Link href="/equipment" className={buttonClasses({ variant: "secondary" })}>
              Active equipment
            </Link>
          ) : emptyDirectory ? undefined : (
            <>
              {addEquipment}
              {directoryTools}
            </>
          )
        }
      />

      {Array.isArray(params.view) ? (
        <EmptyState icon={<Wrench />} title="Multiple equipment views requested"
          description="Choose active equipment or Trash to see records."
          actions={<Link href="/equipment" className={buttonClasses({ variant: "secondary" })}>Active equipment</Link>} />
      ) : trash && (params.system !== undefined || params.ungrouped !== undefined || params.model !== undefined) ? (
        <EmptyState icon={<Trash2 />} title={params.model !== undefined
          ? "Model filters are for active equipment" : "System filters are for active equipment"}
          description="Open Trash without filters to see out-of-service records."
          actions={<Link href="/equipment?view=trash" className={buttonClasses({ variant: "secondary" })}>Show all trash</Link>} />
      ) : placeId !== undefined && total === 0 ? (
        <EmptyState icon={<Wrench />} title={scope ? "No equipment here" : "Location unavailable"}
          description={scope ? "Equipment recorded or mapped to this location appears here." : "This location may have been removed."} />
      ) : emptyDirectory ? (
        <>
          <EmptyState icon={<Wrench />} title="No active equipment"
            description="Add equipment by name, or save a PDF or photo of its instructions and name the equipment later."
            actions={<>
              {addEquipment}
              <Link href="/documents?category=manuals" className={buttonClasses({ variant: "secondary" })}>Start with a manual</Link>
            </>} />
          <nav aria-label="Equipment tools" className="flex flex-wrap gap-2">{directoryTools}</nav>
        </>
      ) : total === 0 ? (
        <EmptyState icon={<Trash2 />} title="Equipment trash is empty"
          description="Out-of-service equipment appears here after it is removed, retired or marked lost."
          note="Permanent deletion is only offered for records with no history or external references." />
      ) : (
        <EquipmentList
          key={JSON.stringify([session.user.id, trash, placeId])}
          today={today}
          accountId={session.user.id}
          groups={groups}
          systems={trash ? [] : listSystemChoices(db)}
          models={trash ? [] : readModelGroups(db)}
          total={total}
          mode={trash ? "trash" : "active"}
          blockers={trashResult?.blockers}
        />
      )}
    </PageScroll>
  );
}
