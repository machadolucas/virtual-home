import type { Route } from "next";
import type { Metadata } from "next";
import Link from "next/link";
import { TargetName } from "@/features/maintenance/TargetName";
import { ScheduleFileLink } from "@/features/maintenance/ScheduleFileLink";
import { readPlanFileCitation } from "@/server/queries/maintenance/planFile";
import { requireSessionPage } from "@/server/auth/session";
import { closureNote, recordedOutcome, recordedWhen } from "@/features/maintenance/recordedWork";
import { Badge, Panel, buttonClasses } from "@/ui";
import { describeDue, formatDate, formatInstant, formatMinutes } from "@/features/maintenance/dueDate";
import { formatQty } from "@/features/maintenance/materials";
import { savedSupplyLine } from "@/features/maintenance/materialDraft";
import { PlanRecordView, type EditablePlan } from "./PlanRecordView";
import { formKindOf, formStateFromRule } from "@/features/maintenance/schedule";
import { loadMembers, maintenanceContext } from "@/server/queries/maintenance/context";
import {
  loadPlanDetail,
  loadProcedureOptions,
  loadProviders,
  listMaterialOptions,
} from "@/server/queries/maintenance/plans";
import { listPlanTargets } from "@/server/queries/maintenance/targets";

export const metadata: Metadata = { title: "Plan" };

const STATUS_LABEL = {
  pending: "Scheduled",
  due: "Due",
  completed: "Done",
  skipped: "Skipped",
  cancelled: "Cancelled",
} as const;

/**
 * One plan: what it is, where its next date comes from, every occurrence it has produced, and the
 * form to change it.
 *
 * The occurrence list is the plan's real record. A skipped occurrence appears as skipped and a
 * cancelled one as cancelled; only a completed one carries a completion, which is the distinction
 * the whole schema exists to keep (AGENTS.md rule 6).
 */
export default async function PlanPage(props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const session = await requireSessionPage(`/plans/${id}`);
  const { db, today, tz } = maintenanceContext(session.user.id);

  const plan = loadPlanDetail(db, id);
  if (plan === null) return <p role="status">This record is unavailable. It may have been removed. Close this view to continue.</p>;

  const sourceFile = readPlanFileCitation(db, plan.id);
  const members = loadMembers(db);
  const formKind = plan.rule === null ? null : formKindOf(plan.rule);
  const editable = plan.status !== "cancelled" && formKind !== null && plan.rule !== null;
  const providers = editable || plan.defaultProviderId ? loadProviders(db) : [];
  const providerName = providers.find((provider) => provider.id === plan.defaultProviderId)?.name;
  const assignedTo = plan.assignmentMode === "shared" ? "Shared with the household"
    : members.find((member) => member.id === plan.assigneeUserId)?.name ?? "Assigned member";
  const estimate = formatMinutes(plan.estimatedMinutes);
  const taskCount = plan.occurrences.length;
  const taskHistorySummary = taskCount === 50 ? "Latest 50 tasks, newest due date first"
    : taskCount > 1 ? `${taskCount} tasks, newest due date first` : taskCount === 1 ? "1 task" : undefined;
  const form: EditablePlan | null = editable && plan.rule ? {
    accountId: session.user.id,
    planId: plan.id,
    savedRule: plan.rule,
    savedTargetName: plan.target?.name,
    initial: {
      target:
        plan.assetId !== null
          ? `asset:${plan.assetId}`
          : plan.systemId !== null
            ? `system:${plan.systemId}`
            : plan.locationId !== null
              ? `location:${plan.locationId}`
              : "",
      title: plan.title,
      description: plan.description ?? "",
      procedureId: plan.procedureId ?? "__none__",
      schedule: formStateFromRule(plan.rule),
      assignmentMode: plan.assignmentMode,
      assigneeUserId: plan.assigneeUserId ?? "",
      priority: plan.priority,
      estimatedMinutes:
        plan.estimatedMinutes === null ? "" : String(plan.estimatedMinutes),
      requiresProfessional: plan.requiresProfessional,
      defaultProviderId: plan.defaultProviderId ?? "__none__",
      materials: plan.materials.map(savedSupplyLine),
      status: plan.status === "paused" ? "paused" : "active",
    },
    targets: listPlanTargets(db),
    procedures: loadProcedureOptions(db),
    parts: listMaterialOptions(db),
    providers: providers.map((provider) => ({ value: provider.id, label: provider.name, hint: provider.trade ?? undefined })),
    members: members.map((member) => ({ id: member.id, name: member.name })),
    today,
    anchorDate: plan.scheduleAnchorDate,
    openFirstDueDate: plan.chosenFirstDue ? plan.openOccurrence?.dueDate : undefined,
  } : null;

  return (
    <PlanRecordView key={session.user.id}
      title={plan.title}
      description={plan.description}
      form={form}
      needsSetup={plan.needsSetup}
      status={plan.status === "cancelled" ? <Badge tone="unknown">Cancelled</Badge>
        : plan.status === "paused" ? <Badge tone="unknown">Paused</Badge> : null}
    >
      {sourceFile && <ScheduleFileLink {...sourceFile} />}
      <Panel title="Where the next date comes from">
        <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs uppercase tracking-[0.06em] text-ink-3">Rule</dt>
            <dd className="mt-0.5 text-ink">{plan.ruleText}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-[0.06em] text-ink-3">Starting point</dt>
            <dd className="vh-tnum mt-0.5 text-ink">
              {plan.scheduleAnchorDate === null
                ? "Not set"
                : formatDate(plan.scheduleAnchorDate)}
            </dd>
            <dd className="text-xs text-ink-3">{plan.chosenFirstDue && plan.scheduleAnchorSource === "user_chosen" && plan.scheduleAnchorDate === plan.chosenFirstDue
              ? "The first task’s due date, chosen at setup." : anchorWording(plan.scheduleAnchorSource)}</dd>
            {plan.scheduleAnchorNote !== null ? (
              <dd className="text-xs text-ink-2">“{plan.scheduleAnchorNote}”</dd>
            ) : null}
          </div>
          <div>
            <dt className="text-xs uppercase tracking-[0.06em] text-ink-3">Open task</dt>
            <dd className="vh-tnum mt-0.5">
              {plan.openOccurrence === null ? (
                <span className="text-ink-3">
                  {plan.status === "cancelled" ? "This plan was cancelled." : plan.needsActiveTargetForSetup
                    ? "Edit the plan and choose an active target before setting a starting point."
                    : plan.needsSetup
                    ? "None — the plan is waiting for a starting point."
                    : plan.status === "active"
                      ? "None right now."
                      : "None while paused."}
                </span>
              ) : (
                <Link
                  href={`/tasks/${plan.openOccurrence.id}`}
                  className="text-accent-text hover:underline"
                >
                  <time dateTime={plan.openOccurrence.dueDate} title={formatDate(plan.openOccurrence.dueDate)}>
                    {describeDue(plan.openOccurrence.dueDate, today)}
                  </time>
                </Link>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-[0.06em] text-ink-3">Last recorded completion</dt>
            <dd className="vh-tnum mt-0.5 text-ink">
              {plan.lastCompletion === null ? (
                <span className="text-ink-3">
                  None. A starting point from setup is not a completion.
                </span>
              ) : (
                <Link href={`/history/completions/${plan.lastCompletion.id}`} scroll={false} className="text-accent-text hover:underline">
                  {recordedOutcome(plan.lastCompletion.outcome, plan.lastCompletion.voidedAtMs)} · {recordedWhen(
                    plan.lastCompletion.completedAtPrecision, plan.lastCompletion.completedLocalDate, plan.lastCompletion.completedAtMs, tz,
                  )}
                </Link>
              )}
            </dd>
          </div>
          {plan.target !== null ? (
            <div className="sm:col-span-2">
              <dt className="text-xs uppercase tracking-[0.06em] text-ink-3">Attached to</dt>
              <dd className="mt-0.5 flex flex-wrap items-center gap-2 text-ink">
                <TargetName target={plan.target} />
                {plan.target.context !== null ? (
                  <span className="text-xs text-ink-3">{plan.target.context}</span>
                ) : null}
                {plan.target.kind === "system" && <Link
                  href={`/equipment/systems?system=${encodeURIComponent(plan.target.id)}`}
                  className={buttonClasses({ variant: "secondary", size: "sm" })}
                >
                  View system
                </Link>}
                {plan.target.locatable && <Link
                  href={(plan.target.locateHref) as Route}
                  className={buttonClasses({ variant: "secondary", size: "sm" })}
                >
                  {plan.target.locateLabel ?? "Locate in house"}
                </Link>}
              </dd>
            </div>
          ) : null}
        </dl>

        {plan.status === "cancelled" ? (
          <p className="mt-4 rounded-md border border-line bg-surface-2 px-3 py-2 text-sm text-ink-2">
            Cancelled
            {plan.cancelledAtMs === null ? "" : ` ${formatInstant(plan.cancelledAtMs, tz)}`}
            {plan.cancelReason && <span className="mt-1 block">{plan.cancelReason}</span>}
          </p>
        ) : null}
      </Panel>

      <Panel title="Plan details">
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-ink-3">Assigned to</dt>
            <dd>{assignedTo}</dd>
          </div>
          <div>
            <dt className="text-ink-3">Priority</dt>
            <dd className="capitalize">{plan.priority}</dd>
          </div>
          {estimate ? (
            <div>
              <dt className="text-ink-3">Estimated time</dt>
              <dd>{estimate}</dd>
            </div>
          ) : null}
          {plan.procedureId && plan.procedureTitle ? (
            <div>
              <dt className="text-ink-3">Instructions</dt>
              <dd><Link href={`/procedures/${plan.procedureId}`} className="text-accent-text underline">{plan.procedureTitle}</Link></dd>
            </div>
          ) : null}
          {plan.requiresProfessional || providerName ? (
            <div>
              <dt className="text-ink-3">Professional</dt>
              <dd>{providerName && plan.defaultProviderId ? (
                <Link href={`/providers/${plan.defaultProviderId}`} className="text-accent-text underline">{providerName}</Link>
              ) : "Usually booked with a professional"}</dd>
            </div>
          ) : null}
        </dl>
      </Panel>

      {plan.materials.length > 0 ? (
        <Panel title="Parts this plan requires" flush>
          <ul>
            {plan.materials.map((line) => (
              <li
                key={line.partId}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line px-4 py-2.5 last:border-b-0"
              >
                <span className="text-sm text-ink">
                  {line.partName}
                  {line.isRequired ? "" : " (optional)"}
                </span>
                <span className="vh-tnum text-sm text-ink-2">
                  {formatQty(line.expectedQtyMilli, line.unit)} ·{" "}
                  {formatQty(line.availableMilli, line.unit)} in stock
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <Panel
        title="Task history"
        flush
        footer={taskHistorySummary}
      >
        {plan.occurrences.length === 0 ? (
          <p className="px-4 py-3 text-sm text-ink-3">
            No tasks yet. One is generated as soon as the plan is active and has a starting point.
          </p>
        ) : (
          <ul>
            {plan.occurrences.map((occurrence) => (
              <li
                key={occurrence.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line px-4 py-2.5 last:border-b-0"
              >
                <span className="vh-tnum flex flex-wrap items-baseline gap-2 text-sm">
                  <Link
                    href={`/tasks/${occurrence.id}`}
                    className="text-ink hover:text-accent-text hover:underline"
                  >
                    Due {formatDate(occurrence.dueDate)}
                  </Link>
                  {occurrence.originalDueDate !== occurrence.dueDate ? (
                    <span className="text-xs text-ink-3">
                      originally {formatDate(occurrence.originalDueDate)}
                    </span>
                  ) : null}
                  {occurrence.blockedReason !== null ? (
                    <span className="text-xs text-blocked">waiting: {occurrence.blockedReason}</span>
                  ) : null}
                  {occurrence.closeReason !== null && occurrence.closeReason !== occurrence.status ? (
                    <span className="text-xs text-ink-3">{closureNote(occurrence.status, occurrence.closeReason)}</span>
                  ) : null}
                </span>
                <span className="flex items-center gap-2 text-xs">
                  {occurrence.status === "completed" ? (
                    occurrence.receipt ? (
                      <Link href={`/history/completions/${occurrence.receipt.id}`} scroll={false}
                        className="text-accent-text underline underline-offset-2">
                        {recordedOutcome(occurrence.receipt.outcome, occurrence.receipt.voidedAtMs)}
                        <span className="sr-only"> · View in History</span>
                      </Link>
                    ) : <Badge tone="neutral" size="sm">Closed</Badge>
                  ) : occurrence.status === "skipped" || occurrence.status === "cancelled" ? (
                    <Badge tone="unknown" size="sm">
                      {STATUS_LABEL[occurrence.status]}
                    </Badge>
                  ) : (
                    <Badge tone="due" size="sm">
                      {STATUS_LABEL[occurrence.status]}
                    </Badge>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {plan.rule === null ? (
        <Panel title="This plan cannot be edited here">
          <p className="text-sm text-ink-2">
            Its stored schedule could not be read, so the form is not offered rather than risking
            overwriting it with a guess.
          </p>
        </Panel>
      ) : formKind === null ? (
        <Panel title="Condition-driven plan">
          <p className="text-sm text-ink-2">
            This plan is driven by a Home Assistant condition rule rather than a calendar, so its
            schedule is edited with the rule under Settings → Home Assistant.
          </p>
        </Panel>
      ) : null}
    </PlanRecordView>
  );
}

function anchorWording(source: string): string {
  switch (source) {
    case "completion":
      return "The last recorded completion.";
    case "baseline_exact":
      return "A starting point recorded at setup — not a logged completion.";
    case "baseline_approx":
      return "An approximate starting point recorded at setup — not a logged completion, and exact overdue counts are suppressed.";
    case "user_chosen":
      return "A start date chosen at setup.";
    case "skipped_due_date":
      return "The due date of a task that was skipped — no work was recorded.";
    case "install_date":
      return "The equipment's installation date.";
    default:
      return "No starting point recorded, so nothing is generated.";
  }
}
