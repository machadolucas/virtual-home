import Link from "next/link";
import { HardHat } from "lucide-react";
import { formatDate, relativeDue } from "@/features/maintenance/dueDate";
import { recordedOutcome, recordedWhen } from "@/features/maintenance/recordedWork";
import type { HouseholdMember } from "@/server/queries/maintenance/context";
import type { ListedPlan } from "@/server/queries/maintenance/plans";
import { Avatar, Badge, Panel, buttonClasses } from "@/ui";

interface Props {
  plans: ListedPlan[];
  members: HouseholdMember[];
  today: string;
  tz: string;
}

const recordLink = "text-accent-text hover:underline";

export function PlanList({ plans, members, today, tz }: Props) {
  const scheduled: ListedPlan[] = [];
  const setup: ListedPlan[] = [];
  const other: ListedPlan[] = [];
  const past: ListedPlan[] = [];
  for (const plan of plans) {
    if (plan.openOccurrence) scheduled.push(plan);
    else if (plan.needsSetup) setup.push(plan);
    else if (plan.status === "active" && plan.closedOneTimeTask) past.push(plan);
    else other.push(plan);
  }
  scheduled.sort((a, b) => a.openOccurrence!.dueDate.localeCompare(b.openOccurrence!.dueDate));
  past.sort((a, b) => (b.closedOneTimeTask?.closedAtMs ?? 0) - (a.closedOneTimeTask?.closedAtMs ?? 0));

  function rows(group: ListedPlan[]) {
    return (
      <ul className="divide-y divide-line">
        {group.map(plan => {
          const assignees = plan.assignmentMode === "shared"
            ? members
            : members.filter(member => member.id === plan.assigneeUserId);
          return (
            <li key={plan.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-baseline gap-2">
                  <Link href={`/plans/${plan.id}`} className="text-sm font-medium text-ink hover:underline">
                    {plan.title}
                  </Link>
                  {plan.status === "paused" && <Badge tone="unknown" size="sm">Paused</Badge>}
                  {plan.requiresProfessional && (
                    <Badge tone="neutral" icon={<HardHat aria-hidden="true" />} size="sm">Professional</Badge>
                  )}
                  {plan.priority !== "normal" && (
                    <Badge tone={plan.priority === "low" ? "neutral" : "due"} icon={null} size="sm">{plan.priority}</Badge>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-ink-3">
                  {[plan.ruleText, plan.target?.name, plan.procedureTitle].filter(Boolean).join(" · ")}
                </p>
                <div className="vh-tnum mt-1 flex flex-wrap gap-x-3 gap-y-1 text-sm">
                  <PlanWork plan={plan} today={today} tz={tz} />
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {assignees.map(member => (
                  <Avatar key={member.id} name={member.name} color={member.displayColor} size="sm" labelled />
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <>
      {past.length > 0 && past.length === plans.length && <p className="text-sm text-ink-2">No open tasks.</p>}
      {scheduled.length > 0 && <Panel title="Open tasks" flush>{rows(scheduled)}</Panel>}
      {setup.length > 0 && (
        <Panel title="Waiting for a starting point" subtitle="Choose a starting point to schedule the first task." flush>
          {rows(setup)}
        </Panel>
      )}
      {other.length > 0 && <Panel title="Plans without an open task" flush>{rows(other)}</Panel>}
      {past.length > 0 && (
        <details className="rounded-lg border border-line bg-surface">
          <summary className="cursor-pointer px-4 py-3 text-sm font-medium">Past one-time work ({past.length})</summary>
          {rows(past)}
        </details>
      )}
    </>
  );
}

function PlanWork({ plan, today, tz }: { plan: ListedPlan; today: string; tz: string }) {
  const task = plan.openOccurrence;
  if (!task && plan.needsSetup) {
    return (
      <Link href={{ pathname: `/plans/${plan.id}`, query: { view: "setup" } }} className={buttonClasses({ variant: "secondary", size: "sm" })}>
        Set starting point<span className="sr-only"> for {plan.title}</span>
      </Link>
    );
  }

  const closed = plan.closedOneTimeTask;
  const receipt = closed ? closed.receipt : plan.lastCompletion;
  const due = task && relativeDue(task.dueDate, today, { approximate: plan.scheduleAnchorSource === "baseline_approx" });
  return (
    <>
      {task && (
        <Link href={`/tasks/${task.id}`} className={recordLink}>
          Open task<span className="sr-only"> for {plan.title}</span> · {[formatDate(task.dueDate), due].filter(Boolean).join(" · ")}
        </Link>
      )}
      {closed && (!receipt || closed.status !== "completed") && (
        <Link href={`/tasks/${closed.id}`} className={recordLink}>
          {closed.status === "skipped" ? "Skipped" : closed.status === "cancelled" ? "Cancelled" : "Completed"} · View task
          <span className="sr-only"> for {plan.title}</span>
        </Link>
      )}
      {receipt && (
        <Link href={`/history/completions/${receipt.id}`} className={recordLink}>
          <span className="sr-only">View recorded work for {plan.title}, </span>
          {!closed && "Last recorded work · "}{recordedOutcome(receipt.outcome, receipt.voidedAtMs)} · {recordedWhen(
            receipt.completedAtPrecision, receipt.completedLocalDate, receipt.completedAtMs, tz,
          )}
        </Link>
      )}
    </>
  );
}
