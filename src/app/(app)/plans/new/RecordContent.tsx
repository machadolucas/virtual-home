import { redirect } from "next/navigation";
import { RecordSurface } from "@/features/records/RecordSurface";
import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { PageScroll } from "@/ui/shell";
import { PlanForm } from "@/features/maintenance/PlanForm";
import { loadMembers, maintenanceContext } from "@/server/queries/maintenance/context";
import { loadProcedureOptions, loadProviders, listMaterialOptions } from "@/server/queries/maintenance/plans";
import { listPlanTargets } from "@/server/queries/maintenance/targets";

export const metadata: Metadata = { title: "New plan" };

/** Today and Plans share the same target catalog and authoring controls. */
export default async function NewPlanPage({ taskSearchParams, intercepted = false }: {
  taskSearchParams?: PageProps<"/tasks/new">["searchParams"];
  intercepted?: boolean;
}) {
  const taskEntry = taskSearchParams !== undefined;
  const session = await requireSessionPage(taskEntry ? "/tasks/new" : "/plans/new");
  const { db, today } = maintenanceContext(session.user.id);

  const equipment = (await taskSearchParams)?.equipment ?? null;
  // Ambiguous links get their own empty-target view, separate from the ordinary Today draft.
  if (Array.isArray(equipment) || (equipment !== null && equipment.length > 64)) redirect("/tasks/new?equipment=");
  const targets = listPlanTargets(db);
  const selected = equipment ? targets.find(option => option.value === `asset:${equipment}`) : undefined;

  const form = (
    <PageScroll>
      <PlanForm
        mode="create"
        taskEntry={taskEntry}
        targets={targets}
        initial={selected && { target: selected.value }}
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
  if (!taskEntry) return form;
  return (
    <RecordSurface href="/tasks/new" hub="/today" title={selected ? `Add work for ${selected.label}` : "Add work"}
      queryView={{ name: "equipment", value: equipment }} compact intercepted={intercepted}>
      {form}
    </RecordSurface>
  );
}
