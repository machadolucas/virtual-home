import Link from "next/link";
import { redirect } from "next/navigation";
import { RecordSurface } from "@/features/records/RecordSurface";
import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { PageScroll } from "@/ui/shell";
import { PlanForm } from "@/features/maintenance/PlanForm";
import { loadMembers, maintenanceContext } from "@/server/queries/maintenance/context";
import { loadProcedureOptions, loadProviders, listMaterialOptions } from "@/server/queries/maintenance/plans";
import { readScheduleFileStart } from "@/server/queries/maintenance/planFile";
import { citedFileHref, parseFilePage } from "@/features/maintenance/fileScheduleSource";
import { readProcedureStart } from "@/server/queries/maintenance/procedureStart";
import { listPlanTargets } from "@/server/queries/maintenance/targets";

export const metadata: Metadata = { title: "New plan" };

/** Today and Plans share the same target catalog and authoring controls. */
export default async function NewPlanPage({ taskSearchParams, planSearchParams, intercepted = false }: {
  taskSearchParams?: PageProps<"/tasks/new">["searchParams"];
  planSearchParams?: PageProps<"/plans/new">["searchParams"];
  intercepted?: boolean;
}) {
  const taskEntry = taskSearchParams !== undefined;
  const href = taskEntry ? "/tasks/new" : "/plans/new";
  const session = await requireSessionPage(href);
  const { db, today } = maintenanceContext(session.user.id);

  const search = await (taskSearchParams ?? planSearchParams);
  const equipment = search?.equipment ?? null;
  const instructions = search?.instructions ?? null;
  const filePage = search?.filePage ?? null;
  if (filePage !== null && (Array.isArray(filePage) || filePage.length > 135 || equipment !== null || instructions !== null)) {
    redirect(`${href}?filePage=`);
  }
  const citation = filePage && !taskEntry ? parseFilePage(filePage) : null;
  const file = citation ? readScheduleFileStart(db, citation.fileId, citation.page) : null;
  if (instructions !== null && (equipment !== null || Array.isArray(instructions) || instructions.length > 64)) {
    redirect(`${href}?instructions=`);
  }
  if (Array.isArray(equipment) || (equipment !== null && equipment.length > 64)) redirect(`${href}?equipment=`);
  const source = instructions ? readProcedureStart(db, instructions) : null;
  const unavailableInstructions = instructions !== null && !source;
  const unavailableFile = filePage !== null && !file;
  const targets = unavailableInstructions || unavailableFile ? [] : listPlanTargets(db);
  const sourceUnitId = source?.sourceEquipment?.id ?? equipment;
  const selected = sourceUnitId ? targets.find(option => option.value === `asset:${sourceUnitId}`) : undefined;

  const form = unavailableFile ? (
    <PageScroll>
      <p role="status">This link does not identify an available source for a maintenance schedule.</p>
      {citation ? <Link className="text-accent-text underline" href={citedFileHref(citation.fileId, citation.page)}>Open the source file</Link>
        : <Link className="text-accent-text underline" href="/documents">Browse documents</Link>}
    </PageScroll>
  ) : unavailableInstructions ? (
    <PageScroll>
      <p role="status">This link does not identify a published procedure.</p>
      <Link className="text-accent-text underline" href="/procedures">Find instructions</Link>
    </PageScroll>
  ) : (
    <PageScroll>
      <PlanForm key={session.user.id} accountId={session.user.id}
        mode="create"
        taskEntry={taskEntry}
        targets={targets}
        procedureStart={source ?? undefined}
        fileStart={file ? { ...file, fromEquipmentId: citation?.fromEquipmentId, expectedAccountId: session.user.id } : undefined}
        initial={{ title: source?.title, procedureId: source?.procedureId, target: selected?.value }}
        unavailableEquipment={sourceUnitId !== null && !selected}
        procedures={loadProcedureOptions(db, { includeLinkedEquipment: Boolean(source) })}
        parts={listMaterialOptions(db)}
        providers={loadProviders(db).map((provider) => ({
          value: provider.id,
          label: provider.name,
          hint: provider.trade ?? undefined,
        }))}
        members={loadMembers(db).map((member) => ({ id: member.id, name: member.name }))}
        today={today}
        anchorDate={null}
        askSetup
      />
    </PageScroll>
  );
  const title = taskEntry
    ? source ? `Add work from ${source.title}` : selected ? `Add work for ${selected.label}` : "Add work"
    : file ? `Schedule from ${file.name}${file.page === null ? "" : ` · page ${file.page}`}` : source ? `Schedule maintenance from ${source.title}` : selected ? `Schedule maintenance for ${selected.label}` : "New maintenance plan";
  return (
    <RecordSurface href={href} hub={file ? citedFileHref(file.fileId, file.page, citation?.fromEquipmentId) : source ? `/procedures/${source.procedureId}` : taskEntry ? "/today" : "/plans"} title={title}
      queryView={filePage !== null ? { name: "filePage", value: filePage, exclude: ["equipment", "instructions"] }
        : instructions !== null ? { name: "instructions", value: instructions, exclude: ["equipment", "filePage"] }
        : { name: "equipment", value: equipment, exclude: ["instructions", "filePage"] }} compact intercepted={intercepted}>
      {form}
    </RecordSurface>
  );
}
