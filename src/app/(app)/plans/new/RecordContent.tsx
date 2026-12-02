import Link from "next/link";
import { redirect } from "next/navigation";
import { RecordSurface } from "@/features/records/RecordSurface";
import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { PageScroll } from "@/ui/shell";
import { PlanForm } from "@/features/maintenance/PlanForm";
import { loadMembers, maintenanceContext } from "@/server/queries/maintenance/context";
import { loadProcedureOptions, loadProviders, listMaterialOptions } from "@/server/queries/maintenance/plans";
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
  const session = await requireSessionPage(taskEntry ? "/tasks/new" : "/plans/new");
  const { db, today } = maintenanceContext(session.user.id);

  const search = await (taskSearchParams ?? planSearchParams);
  const equipment = search?.equipment ?? null;
  const instructions = taskEntry ? search?.instructions ?? null : null;
  if (instructions !== null && (equipment !== null || Array.isArray(instructions) || instructions.length > 64)) {
    redirect("/tasks/new?instructions=");
  }
  const source = instructions ? readProcedureStart(db, instructions) : null;
  // Ambiguous links get their own empty-target view, separate from the ordinary Today draft.
  if (Array.isArray(equipment) || (equipment !== null && equipment.length > 64)) redirect(taskEntry ? "/tasks/new?equipment=" : "/plans/new?equipment=");
  const unavailableInstructions = instructions !== null && !source;
  const targets = unavailableInstructions ? [] : listPlanTargets(db);
  const selected = equipment ? targets.find(option => option.value === `asset:${equipment}`) : undefined;

  const form = unavailableInstructions ? (
    <PageScroll>
      <p role="status">This link does not identify a published procedure.</p>
      <Link className="text-accent-text underline" href="/procedures">Find instructions</Link>
    </PageScroll>
  ) : (
    <PageScroll>
      <PlanForm
        mode="create"
        taskEntry={taskEntry}
        targets={targets}
        procedureStart={source ?? undefined}
        initial={source ? { title: source.title, procedureId: source.procedureId } : selected && { target: selected.value }}
        unavailableEquipment={equipment !== null && !selected}
        procedures={loadProcedureOptions(db)}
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
  if (!taskEntry) return (
    <RecordSurface href="/plans/new" hub="/plans" title={selected ? `Schedule maintenance for ${selected.label}` : "New maintenance plan"}
      queryView={{ name: "equipment", value: equipment }} compact intercepted={intercepted}>
      {form}
    </RecordSurface>
  );
  return (
    <RecordSurface href="/tasks/new" hub={source ? `/procedures/${source.procedureId}` : "/today"}
      title={source ? `Add work from ${source.title}` : selected ? `Add work for ${selected.label}` : "Add work"}
      queryView={instructions !== null ? { name: "instructions", value: instructions, exclude: "equipment" }
        : { name: "equipment", value: equipment, exclude: "instructions" }} compact intercepted={intercepted}>
      {form}
    </RecordSurface>
  );
}
