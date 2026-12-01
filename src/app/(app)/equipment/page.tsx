import type { Metadata } from "next";
import Link from "next/link";
import { Plus, Radio, Trash2, Wrench } from "lucide-react";
import { requireSessionPage } from "@/server/auth/session";
import { EmptyState, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { pageContext } from "@/server/queries/settings/household";
import { listEquipment } from "@/server/queries/assets/list";
import { listTrashEquipment } from "@/server/queries/assets/trash";
import { equipmentLocationScope } from "@/server/queries/houseLocations";
import { OpenCreatedEquipment } from "./OpenCreatedEquipment";
import { EquipmentList } from "./EquipmentList";

export const metadata: Metadata = { title: "Equipment" };

/**
 * `/equipment` — every piece of equipment, grouped by where it is.
 *
 * The battery column is the reason this page is careful: it shows a percentage only when there is
 * a reading recent enough to believe. No reading is "Battery unknown", an old one is "Last read
 * 40 %", and **neither is ever 0 %** (CLAUDE.md rule 8). A smoke alarm we know nothing about needs
 * a different reaction from one with a flat battery.
 */
export default async function EquipmentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireSessionPage("/equipment");
  const params = await searchParams;
  const trash = firstValue(params["view"]) === "trash";
  const placeId = Array.isArray(params.location) ? "" : params.location;
  const { db, household, nowMs } = pageContext();
  const scope = placeId ? equipmentLocationScope(db, placeId) : null;
  const options = {
    nowMs,
    batteryThresholdPct: household.batteryThresholdPct,
    batteryStaleHours: household.batteryStaleHours,
    locationIds: placeId !== undefined ? [...(scope?.ids ?? [])] : undefined,
    buildingScope: scope?.kind === "building",
  };
  const trashResult = trash ? listTrashEquipment(db, options) : null;
  const { groups, total } = trashResult ?? listEquipment(db, options);

  return (
    <PageScroll>
      <OpenCreatedEquipment />
      <PageHeader
        eyebrow="House"
        title={scope ? `${trash ? "Equipment trash" : "Equipment"} in ${scope.name}` : trash ? "Equipment trash" : "Equipment"}
        description={
          placeId !== undefined ? undefined : trash
            ? "Out-of-service records. Unused records can be permanently deleted; anything tied to history or another part of the house is kept."
            : "Find equipment by room to see its readings, manuals and maintenance."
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
              <Link href="/equipment" className={buttonClasses({ variant: "secondary" })}>All equipment</Link>
            </>
          ) : trash ? (
            <Link href="/equipment" className={buttonClasses({ variant: "secondary" })}>
              Active equipment
            </Link>
          ) : (
            <>
            <Link href="/equipment/new" className={buttonClasses({ variant: "primary" })}>
              <Plus aria-hidden="true" className="size-4" />
              Add equipment
            </Link>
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
            <Link href="/settings/home-assistant" className={buttonClasses({ variant: "secondary" })}>
              <Radio aria-hidden="true" className="size-4" />
              Import from Home Assistant
            </Link>
            </>
          )
        }
      />

      {placeId !== undefined && total === 0 ? (
        <EmptyState icon={<Wrench />} title={scope ? "No equipment here" : "Location unavailable"}
          description={scope ? "Equipment recorded or mapped to this location appears here." : "This location may have been removed."} />
      ) : total === 0 ? (
        <EmptyState
          icon={trash ? <Trash2 /> : <Wrench />}
          title={trash ? "Equipment trash is empty" : "No equipment recorded yet"}
          description={
            trash
              ? "Out-of-service equipment appears here after it is removed, retired or marked lost."
              : "Add a unit by hand, or import one from Home Assistant — the registry cache already knows every device your instance has."
          }
          bullets={
            trash
              ? undefined
              : [
                  "What it is, where it is, and what it consumes — so a task can pre-fill its materials.",
                  "Its Home Assistant entities with a role each, bound by registry id so a rename in HA changes nothing.",
                  "Battery level from the canonical battery entity, shown as a percentage only when the reading is recent.",
                  "Its whole service history, and the history of the units it replaced.",
                ]
          }
          actions={
            trash ? undefined : (
              <>
              <Link href="/equipment/new" className={buttonClasses({ variant: "primary" })}>
                Add the first unit
              </Link>
              <Link
                href="/settings/home-assistant"
                className={buttonClasses({ variant: "secondary" })}
              >
                <Radio aria-hidden="true" className="size-4" />
                Import from Home Assistant
              </Link>
              </>
            )
          }
          note={
            trash
              ? "Permanent deletion is only offered for records with no history or external references."
              : "Nothing appears here from a sensor alone. A device becomes equipment when somebody says it is."
          }
        />
      ) : (
        <EquipmentList
          key={`${trash ? "trash" : "active"}:${placeId ?? ""}`}
          groups={groups}
          total={total}
          mode={trash ? "trash" : "active"}
          blockers={trashResult?.blockers}
        />
      )}
    </PageScroll>
  );
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
