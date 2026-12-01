import type { Metadata } from "next";
import Link from "next/link";
import { ClipboardList, Plus } from "lucide-react";
import { requireSessionPage } from "@/server/auth/session";
import { EmptyState, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { PlanList } from "./PlanList";
import { loadMembers, maintenanceContext } from "@/server/queries/maintenance/context";
import { loadPlans } from "@/server/queries/maintenance/plans";

export const metadata: Metadata = { title: "Maintenance plans" };

/**
 * Every recurring obligation in the house, with its next date and its rule spelled out in words.
 *
 * The rule text comes from the domain's own `describeRule`, so the list cannot describe a schedule
 * differently from the way the scheduler applies it.
 */
export default async function PlansPage() {
  const session = await requireSessionPage("/plans");
  const { db, today, tz } = maintenanceContext(session.user.id);
  const plans = loadPlans(db);
  const members = loadMembers(db);
  const createPlanLink = (
    <Link href="/plans/new" className={buttonClasses({ variant: "primary", size: "sm" })}>
      <Plus aria-hidden="true" className="size-4" />
      New plan
    </Link>
  );

  return (
    <PageScroll>
      <PageHeader
        eyebrow="Household"
        title="Maintenance plans"
        description="Upcoming maintenance and the plans that schedule it."
        actions={plans.length > 0 && createPlanLink}
      />

      {plans.length === 0 ? (
        <EmptyState
          icon={<ClipboardList />}
          title="No plans yet"
          description="Set a schedule for work such as changing a filter every six months. The next task appears on Today."
          actions={createPlanLink}
        />
      ) : null}

      <PlanList plans={plans} members={members} today={today} tz={tz} />
    </PageScroll>
  );
}
