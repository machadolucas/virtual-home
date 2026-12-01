import type { Metadata } from "next";
import { requireSessionPage } from "@/server/auth/session";
import { PageScroll } from "@/ui/shell";
import { PlanForm } from "@/features/maintenance/PlanForm";
import { loadMembers, maintenanceContext } from "@/server/queries/maintenance/context";
import { loadProcedureOptions, loadProviders, listMaterialOptions } from "@/server/queries/maintenance/plans";
import { listPlanTargets } from "@/server/queries/maintenance/targets";

export const metadata: Metadata = { title: "New plan" };

/** Today and Plans share the same target catalog and authoring controls. */
export default async function NewPlanPage({ taskEntry = false }: { taskEntry?: boolean }) {
  const session = await requireSessionPage(taskEntry ? "/tasks/new" : "/plans/new");
  const { db, today } = maintenanceContext(session.user.id);

  return (
    <PageScroll>
      <PlanForm
        mode="create"
        taskEntry={taskEntry}
        targets={listPlanTargets(db)}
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
}
