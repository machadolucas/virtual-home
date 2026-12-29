import { RepeatWorkLink } from "@/features/maintenance/RepeatWorkLink";
import { readRepeatWork } from "@/server/queries/maintenance/repeatWork";
import { VisitPaperwork } from "@/features/documents/VisitPaperwork";
import type { Route } from "next";

import { AddToProject } from "@/features/projects/AddToProject";
import { ProcedureEquipmentNotes, ProcedureReferenceList } from "@/features/maintenance/ProcedureSupportingDetails";
import type { Metadata } from "next";
import Link from "next/link";
import { TargetName } from "@/features/maintenance/TargetName";
import { ScheduleFileLink } from "@/features/maintenance/ScheduleFileLink";
import { readPlanFileCitation } from "@/server/queries/maintenance/planFile";
import { HardHat, MapPin } from "lucide-react";
import { Avatar, Badge, Panel, StatusBadge, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { requireSessionPage } from "@/server/auth/session";
import { reopenReview, type ReopenReview } from "@/domain/occurrence";
import { addDaysLocal, instantOf, localTimeOf } from "@/domain/time";
import {
  relativeDue,
  describeWindow,
  formatDate,
  formatInstant,
  formatMinutes,
  occurrenceStatusKind,
} from "@/features/maintenance/dueDate";
import { closureNote, recordedOutcome, recordedWhen, recordedWho } from "@/features/maintenance/recordedWork";
import { BookingControls } from "@/features/maintenance/BookingControls";
import { ConditionChoices } from "@/features/maintenance/ConditionChoices";
import { PhotoUploader } from "@/features/maintenance/PhotoUploader";
import { ProcedureRunner } from "@/features/maintenance/ProcedureRunner";
import { bookingDateText, BOOKING_STATUS_PREFIX } from "@/features/maintenance/bookingSummary";
import { ReassignControl, ReopenButton } from "@/features/maintenance/TaskActions";
import { canRecordFromToday } from "@/features/maintenance/grouping";
import { TaskActionBar } from "@/features/maintenance/TaskActionBar";
import { TaskPhotoCatalog } from "@/features/maintenance/TaskPhotoCatalog";
import { TaskReadingsProvider } from "@/features/maintenance/TaskReadings";
import { TaskReceiptFocus } from "@/features/maintenance/TaskReceiptFocus";
import { VoidCompletionButton } from "@/features/maintenance/VoidDialog";
import { formatQty } from "@/features/maintenance/materials";
import { loadMembers, maintenanceContext } from "@/server/queries/maintenance/context";
import { loadProviders } from "@/server/queries/maintenance/plans";
import { loadTaskDetail, type FrozenProcedure } from "@/server/queries/maintenance/task";
import { MaterialsPanel } from "./MaterialsPanel";
import { PlanHistory, Timeline } from "./Timeline";

export const metadata: Metadata = { title: "Task" };

const closedTaskLabel = {
  pending: null,
  due: null,
  completed: "Closed",
  skipped: "Skipped",
  cancelled: "Cancelled",
} as const;

const undoReasons: Record<NonNullable<ReopenReview["blocked"]>, string> = {
  successor_touched: "The follow-up already has activity.",
  schedule_changed: "The schedule has changed since this task closed.",
  plan_cancelled: "The plan was cancelled.",
  not_reopenable: "An earlier task replaced this follow-up.",
  reopen_window_expired: "The time limit for reopening has passed.",
  replacement_recorded: "The equipment was replaced as part of this work.",
};

/**
 * The task page — and on a phone, *the* screen: instructions, materials, photos, completion.
 *
 * Three things are deliberate about the layout:
 *  - the instructions come from the occurrence's frozen procedure version, never from the
 *    procedure's current one;
 *  - the actions live in a sticky bottom bar, because that is where a thumb is while the other
 *    hand is holding a filter;
 *  - "Complete…" opens a dialog. A task is never completed by a single tap, because a completion
 *    is a factual claim about who did what, when, with which parts.
 */
export default async function TaskPage(props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  const session = await requireSessionPage(`/tasks/${id}`);
  const viewerId = session.user.id;

  const { db, ctx, settings, today, tz, nowMs } = maintenanceContext(viewerId);
  const task = loadTaskDetail(db, id, today);
  if (task === null) return <p role="status">This record is unavailable. It may have been removed. Close this view to continue.</p>;

  const sourceFile = task.planId ? readPlanFileCitation(db, task.planId) : null;
  const members = loadMembers(db);
  const historicalMembers = loadMembers(db, { includeInactive: true });
  const providers = loadProviders(db);
  const kind = occurrenceStatusKind(task, today);
  const timing = relativeDue(task.dueDate, today, { approximate: task.approximateAnchor });
  const closedLabel = closedTaskLabel[task.status];
  const open = closedLabel === null;
  const review = open ? null : reopenReview(db, ctx, task.id);
  const successor = review?.successor
    ? { id: review.successor.id, title: review.successor.title, dueDate: review.successor.dueDate }
    : null;
  const undoDetails = (
    <>
      {successor && (
        <Link
          href={`/tasks/${encodeURIComponent(successor.id)}`}
          prefetch={false}
          scroll={false}
          className="mt-2 block break-words py-2 text-sm font-medium text-accent-text underline-offset-4 hover:underline"
        >
          {review?.blocked && review.blocked !== "successor_touched" ? "Current task" : "Follow-up"}
          {" · "}{successor.title} · due {formatDate(successor.dueDate)}
        </Link>
      )}
      {review?.blocked && (
        <p className="mt-2 text-sm text-ink-2">
          {task.status === "completed" ? "This completion cannot be voided." : "This task cannot be reopened."}
          {" "}{review.blocked === "schedule_changed" && task.source === "condition"
            ? "The condition has changed since this task closed."
            : undoReasons[review.blocked]}
        </p>
      )}
    </>
  );
  const reason = closureNote(task.status, task.closeReason);
  const window = describeWindow(task.windowStartDate, task.windowEndDate, today);
  const assignees =
    task.assignmentMode === "shared"
      ? members
      : members.filter((member) => member.id === task.assigneeUserId);
  const canSnooze =
    task.assignmentMode === "shared" ||
    task.assigneeUserId === viewerId ||
    task.assigneeUserId === null;

  const bookingDate = task.booking === null ? null : bookingDateText(task.booking.status, task.booking.scheduledLocalDate);
  const completeProps = {
    title: task.title,
    targetLabel: task.target
      ? [task.target.name, task.target.placeName ?? task.target.context].filter(Boolean).join(" · ")
      : undefined,
    dueDate: task.dueDate,
    today,
    viewerId,
    members: members.map((member) => ({ id: member.id, name: member.name })),
    providers: providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      trade: provider.trade,
    })),
    materials: task.materials,
    estimatedMinutes: task.estimatedMinutes,
    assetName: task.target?.kind === "asset" ? task.target.name : null,
    savedProduct: task.target?.savedProduct,
  };

  const when = task.liveCompletion && recordedWhen(
    task.liveCompletion.precision, task.liveCompletion.completedLocalDate, task.liveCompletion.completedAtMs, tz,
  );
  const outcome = task.liveCompletion && recordedOutcome(task.liveCompletion.outcome, task.liveCompletion.voidedAtMs);
  const repeat = task.liveCompletion ? readRepeatWork(db, task.liveCompletion.id) : null;
  const recordedWork = task.liveCompletion === null ? null : (
    <div id={`completion-${task.liveCompletion.id}`} tabIndex={-1} role="region" aria-label="Work receipt">
      <Panel
        title={
          task.liveCompletion.voidedAtMs === null
            ? "Recorded work"
            : "Recorded work, then voided"
        }
      >
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-ink-3">When</dt>
            <dd className="vh-tnum text-ink">{when}</dd>
          </div>
          <div>
            <dt className="text-ink-3">Who</dt>
            <dd className="text-ink">
              {recordedWho(historicalMembers, task.liveCompletion.performedByUserId, task.liveCompletion.performedByProviderName, task.liveCompletion.recordedBy)}
            </dd>
          </div>
          {task.liveCompletion.effortMinutes !== null ? (
            <div>
              <dt className="text-ink-3">Effort</dt>
              <dd className="vh-tnum text-ink">
                {formatMinutes(task.liveCompletion.effortMinutes)}
              </dd>
            </div>
          ) : null}
          <div>
            <dt className="text-ink-3">Outcome</dt>
            <dd className="text-ink">
              {outcome}
              {task.liveCompletion.stockResolution === "none" ||
              task.liveCompletion.stockResolution === "sufficient"
                ? ""
                : ` · stock: ${task.liveCompletion.stockResolution.replace(/_/g, " ")}`}
            </dd>
          </div>
          {task.liveCompletion.voidedAtMs !== null ? (
            <div className="sm:col-span-2">
              <dt className="text-ink-3">Voided</dt>
              <dd className="text-overdue">
                {formatInstant(task.liveCompletion.voidedAtMs, tz)}
                {task.liveCompletion.voidReason === null
                  ? ""
                  : ` — ${task.liveCompletion.voidReason}`}
              </dd>
            </div>
          ) : null}
        </dl>

        {task.liveCompletion.materials.length > 0 ? (
          <ul className="mt-3 flex flex-col gap-1 text-sm text-ink-2">
            {task.liveCompletion.materials.map((line, index) => (
              <li key={`${line.partId}-${index}`} className="vh-tnum">
                <Link href={`/supplies/${encodeURIComponent(line.partId)}`} scroll={false} prefetch={false}
                  className="font-medium text-accent-text hover:underline">{line.partName}</Link>
                {": "}{formatQty(line.actualQtyMilli, line.unit)}
                {line.expectedQtyMilli === null || line.expectedQtyMilli === line.actualQtyMilli
                  ? ""
                  : ` (expected ${formatQty(line.expectedQtyMilli, line.unit)})`}
                {line.shortfallMilli > 0
                  ? ` · ${formatQty(line.shortfallMilli, line.unit)} short, ${line.resolution.replace(/_/g, " ")}`
                  : ""}
              </li>
            ))}
          </ul>
        ) : null}

        {task.liveCompletion.notes !== null ? (
          <p className="mt-3 whitespace-pre-wrap text-sm text-ink-2">
            {task.liveCompletion.notes}
          </p>
        ) : null}
        {task.status === "completed" && undoDetails}
        <div className="mt-3 flex flex-wrap items-start justify-between gap-2">
          <Link
            href={`/history/completions/${encodeURIComponent(task.liveCompletion.id)}`}
            prefetch={false}
            scroll={false}
            className="inline-flex min-h-11 items-center text-sm font-medium text-accent-text underline-offset-4 hover:underline"
          >
            View in History
          </Link>
          <RepeatWorkLink prior={repeat} />
          <details className="text-sm">
            <summary className="cursor-pointer rounded px-2 py-3 text-ink-2">Receipt actions</summary>
            <div className="flex flex-col items-start gap-2 pb-2">
              <AddToProject entityKind="completion" entityId={task.liveCompletion.id} label="Add receipt to project" />
              {task.status === "completed" && task.liveCompletion.voidedAtMs === null && review?.blocked === null && (
                <VoidCompletionButton
                  key={task.liveCompletion.id}
                  completionId={task.liveCompletion.id}
                  occurrenceId={task.id}
                  receipt={`${outcome} · ${when}`}
                  successor={successor}
                  hasMatchingTask={Boolean(repeat?.openTaskId)}
                />
              )}
            </div>
          </details>
        </div>
        <VisitPaperwork db={db} accountId={session.user.id} visit={{ type: "completion", id: task.liveCompletion.id }}
          readOnly={task.liveCompletion.voidedAtMs !== null} />
      </Panel>
    </div>
  );

  return (
    <TaskReadingsProvider key={`${viewerId}:${task.id}`}>
      <TaskPhotoCatalog accountId={viewerId} occurrenceId={task.id} photos={task.photos}>
    <PageScroll>
      <TaskReceiptFocus completionId={task.liveCompletion?.id ?? null} />
      <PageHeader
        eyebrow={
          task.plan === null ? (
            "Ad-hoc task"
          ) : (
            <Link href={`/plans/${task.plan.id}`} className="text-accent-text underline underline-offset-2">
              View maintenance plan{task.plan.title === task.title ? "" : ` · ${task.plan.title}`}
            </Link>
          )
        }
        title={task.title}
        description={task.description ?? undefined}
        actions={open ? <StatusBadge kind={kind} /> : <Badge>{closedLabel}</Badge>}
      />

      {!open && recordedWork}

      <div className="flex justify-end"><AddToProject entityKind="occurrence" entityId={task.id} label="Add task to project" /></div>
      <Panel>
        <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
          <div>
            <dt className="text-xs uppercase tracking-[0.06em] text-ink-3">Due</dt>
            <dd className="vh-tnum mt-0.5 text-ink">
              <time dateTime={task.dueDate}>{formatDate(task.dueDate)}</time>
              {open && timing && <span className={kind === "overdue" ? "ml-2 text-overdue" : "ml-2 text-ink-3"}>{timing}</span>}
            </dd>
            {task.originalDueDate !== task.dueDate ? (
              <dd className="vh-tnum text-xs text-ink-3">
                Originally due {formatDate(task.originalDueDate)} — postponed, not rescheduled: the
                plan’s interval is unchanged.
              </dd>
            ) : null}
            {task.approximateAnchor ? (
              <dd className="text-xs text-ink-3">
                The schedule was started from an approximate date, so exact overdue counts are not
                shown.
              </dd>
            ) : null}
          </div>

          <div>
            <dt className="text-xs uppercase tracking-[0.06em] text-ink-3">Assigned to</dt>
            <dd className="mt-0.5 flex flex-wrap items-center gap-2">
              {assignees.length === 0 ? (
                <span className="text-ink-3">Nobody</span>
              ) : (
                assignees.map((member) => (
                  <span key={member.id} className="flex items-center gap-1.5 text-ink">
                    <Avatar name={member.name} color={member.displayColor} size="xs" />
                    {member.name}
                  </span>
                ))
              )}
              {task.assignmentMode === "shared" ? (
                <Badge tone="neutral" icon={null} size="sm">
                  Shared
                </Badge>
              ) : null}
            </dd>
            {open ? (
              <dd className="mt-1.5">
                <ReassignControl
                  occurrenceId={task.id}
                  assignmentMode={task.assignmentMode}
                  assigneeUserId={task.assigneeUserId}
                  members={completeProps.members}
                />
                <span className="mt-1 block text-xs text-ink-3">
                  Changes this task only — the plan’s own assignment is edited on the plan page.
                </span>
              </dd>
            ) : null}
          </div>

          <div>
            <dt className="text-xs uppercase tracking-[0.06em] text-ink-3">Priority and effort</dt>
            <dd className="mt-0.5 text-ink">
              {task.priority === "normal" ? "Normal priority" : `${task.priority} priority`}
              {formatMinutes(task.estimatedMinutes) === null
                ? ""
                : ` · about ${formatMinutes(task.estimatedMinutes)}`}
            </dd>
          </div>

          <div className="sm:col-span-2 lg:col-span-2">
            <dt className="text-xs uppercase tracking-[0.06em] text-ink-3">What it is attached to</dt>
            <dd className="mt-0.5 flex flex-wrap items-center gap-2 text-ink">
              {task.target === null ? (
                <span className="text-ink-3">No target recorded</span>
              ) : (
                <>
                  <TargetName target={task.target} condition={task.source === "condition"} />
                  {task.target.context !== null ? (
                    <span className="text-xs text-ink-3">{task.target.context}</span>
                  ) : null}
                  {task.target.kind === "system" && <Link
                    href={`/equipment/systems?system=${encodeURIComponent(task.target.id)}`}
                    className={buttonClasses({ variant: "secondary", size: "sm" })}
                  >
                    View system
                  </Link>}
                  {task.target.locatable && <Link
                    href={(task.target.locateHref) as Route}
                    className={buttonClasses({ variant: "secondary", size: "sm" })}
                  >
                    <MapPin aria-hidden="true" className="size-3.5" />
                    {task.target.locateLabel ?? "Locate in house"}
                  </Link>}
                </>
              )}
            </dd>
          </div>

          {task.plan !== null ? (
            <div>
              <dt className="text-xs uppercase tracking-[0.06em] text-ink-3">Schedule</dt>
              <dd className="mt-0.5 text-ink">{task.plan.ruleText}</dd>
              <dd className="vh-tnum text-xs text-ink-3">
                {task.chosenFirstDue
                  ? `The first due date was set to ${formatDate(task.originalDueDate)} at setup.`
                  : task.plan.scheduleAnchorDate === null
                  ? "No starting point recorded."
                  : `Measured from ${formatDate(task.plan.scheduleAnchorDate)} (${anchorWording(task.plan.scheduleAnchorSource)}).`}
              </dd>
            </div>
          ) : null}
        </dl>

        {sourceFile && <div className="mt-3"><ScheduleFileLink {...sourceFile} /></div>}

        {task.blockedReason !== null ? (
          <p className="mt-4 rounded-md border border-blocked/45 bg-blocked-soft px-3 py-2 text-sm text-blocked">
            Waiting: {task.blockedReason}
            {task.blockedAtMs === null ? "" : ` (since ${formatInstant(task.blockedAtMs, tz)})`}.
            Reminders are still running — being blocked is not being done.
          </p>
        ) : null}

        {task.booking !== null ? (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-blocked/45 bg-blocked-soft px-3 py-2 text-sm text-blocked">
            <HardHat aria-hidden="true" className="size-4" />
            <span>
              {BOOKING_STATUS_PREFIX[task.booking.status]}{" "}
              <Link href={`/providers/${task.booking.providerId}`} className="underline">{task.booking.providerName}</Link>
              {bookingDate === null ? "" : ` · ${bookingDate}`}
              {task.booking.scheduledStartMs == null ? "" : ` · ${localTimeOf(task.booking.scheduledStartMs, tz)}`}
              {task.booking.scheduledEndMs == null ? "" : `–${localTimeOf(task.booking.scheduledEndMs, tz)}`}
              {task.booking.windowNote === null ? "" : `, ${task.booking.windowNote}`}
              {task.booking.reference === null ? "" : ` · ref ${task.booking.reference}`}.
              {open ? " Record the work after the visit." : ""}
            </span>
            {/* Appointments move, and the action bar hides "Book a professional" as soon as one
                exists — so without this control the first booking somebody typed was the only one
                the task could ever have. */}
            {open ? (
              <span className="ms-auto">
                <BookingControls
                  key={task.booking.id}
                  occurrenceId={task.id}
                  bookingId={task.booking.id}
                  updatedAtMs={task.booking.updatedAtMs}
                  providerId={task.booking.providerId}
                  providers={[...providers.map((p) => ({ value: p.id, label: p.name, hint: p.trade ?? undefined })), ...(task.booking.providerId && !providers.some((p) => p.id === task.booking?.providerId) ? [{ value: task.booking.providerId, label: task.booking.providerName, hint: "Archived · existing booking" }] : [])]}
                  startTime={task.booking.scheduledStartMs == null ? "" : localTimeOf(task.booking.scheduledStartMs, tz)}
                  endTime={task.booking.scheduledEndMs == null ? "" : localTimeOf(task.booking.scheduledEndMs, tz)}
                  contactNote={task.booking.contactNote}
                  status={task.booking.status}
                  scheduledLocalDate={task.booking.scheduledLocalDate}
                  windowNote={task.booking.windowNote}
                  reference={task.booking.reference}
                />
              </span>
            ) : null}
          </div>
        ) : null}

        {task.booking && <VisitPaperwork db={db} accountId={session.user.id} visit={{ type: "booking", id: task.booking.id }}
          readOnly={!open || task.booking.status === "cancelled" || task.booking.status === "no_show"} />}

        {window !== null ? (
          <p className="mt-3 text-sm text-ink-2">
            This task belongs to a season: {window.label}.
            {open && window.closed
              ? " The window has closed. The task stays open, and completing it late still satisfies this year."
              : ""}
          </p>
        ) : null}

        {task.missedSeriesDates.length > 0 ? (
          <p className="mt-3 text-sm text-ink-2">
            {task.missedSeriesDates.length} scheduled{" "}
            {task.missedSeriesDates.length === 1 ? "date" : "dates"} passed while this stayed open:{" "}
            {task.missedSeriesDates.map((date) => formatDate(date)).join(", ")}. Nothing was recorded
            as done for them.
          </p>
        ) : null}
      </Panel>

      {task.condition !== null && task.condition.recovered && open ? (
        <ConditionChoices
          occurrenceId={task.id}
          openedValue={task.condition.openedValue}
          latestValue={task.condition.latestValue}
          latestValid={task.condition.latestValid}
          entityId={task.condition.entityId}
          complete={completeProps}
        />
      ) : null}

      {task.condition !== null && !task.condition.recovered ? (
        <Panel title="Why this task exists" subtitle={task.condition.ruleName}>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-ink-3">Reading when it opened</dt>
              <dd className="vh-tnum text-ink">
                {task.condition.openedValue === null
                  ? "Not recorded"
                  : `${task.condition.openedValue} %`}
              </dd>
            </div>
            <div>
              <dt className="text-ink-3">Latest reading</dt>
              <dd className="vh-tnum text-ink">
                {task.condition.latestValid && task.condition.latestValue !== null
                  ? `${task.condition.latestValue} %`
                  : "No usable reading"}
                {task.condition.stale ? " (stale)" : ""}
              </dd>
            </div>
            <div>
              <dt className="text-ink-3">Threshold</dt>
              <dd className="vh-tnum text-ink">
                {task.condition.thresholdPct === null
                  ? "Household default"
                  : `${task.condition.thresholdPct} %`}
              </dd>
            </div>
          </dl>
          {task.condition.entityId !== null ? (
            <p className="mt-2 font-mono text-xs text-ink-3">{task.condition.entityId}</p>
          ) : null}
        </Panel>
      ) : null}

      {task.procedure !== null ? (
        <ProcedureRunner
          occurrenceId={task.id}
          procedureTitle={task.procedure.procedureTitle}
          version={task.procedure.version}
          versionStatus={task.procedure.status}
          prerequisites={task.procedure.prerequisites}
          safetyNotes={task.procedure.safetyNotes}
          steps={task.procedure.steps}
          looseChecklist={task.procedure.looseChecklist}
          tools={task.procedure.tools}
          progress={task.progress}
          readOnly={!open}
        />
      ) : (
        <Panel title="Instructions">
          <p className="text-sm text-ink-3">
            No procedure is attached to this task.
            {task.plan === null
              ? " Ad-hoc work often does not need one."
              : " Attach one to the plan if this is something worth writing down."}
          </p>
          {task.plan !== null ? (
            <div className="mt-3">
              <Link
                href={`/plans/${task.plan.id}`}
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                Edit the plan
              </Link>
            </div>
          ) : null}
        </Panel>
      )}

      {task.procedure !== null && task.procedure.references.length > 0 ? (
        <Panel title="References">
          <ProcedureReferenceList references={task.procedure.references} />
        </Panel>
      ) : null}

      {task.procedure && (
        <TaskEquipmentNotes
          notes={task.procedure.equipmentNotes}
          unitId={task.target?.kind === "asset" ? task.target.id : null}
        />
      )}

      <MaterialsPanel
        occurrenceId={task.id}
        materials={task.materials}
        open={open}
        blocked={task.blockedReason !== null}
      />

      <PhotoUploader
        key={`${viewerId}:${task.id}:${task.completionId ?? "occurrence"}`}
        accountId={viewerId}
        occurrenceId={task.id}
        scope={task.completionId === null ? "occurrence" : "completion"}
        entityId={task.completionId ?? task.id}
        readOnly={!open && task.completionId === null}
      />

      {open && recordedWork}

      <Timeline events={task.events} members={historicalMembers} tz={tz} />
      <PlanHistory entries={task.history} members={historicalMembers} tz={tz} />

      {open ? (
        <TaskActionBar
          allowRecordLink={canRecordFromToday(task, today)}
          occurrenceId={task.id}
          title={task.title}
          targetLabel={completeProps.targetLabel}
          dueDate={task.dueDate}
          originalDueDate={task.originalDueDate}
          today={today}
          limitDate={addDaysLocal(task.originalDueDate, settings.maxPostponeDays)}
          viewerId={viewerId}
          members={completeProps.members}
          providers={providers.map((provider) => ({
            id: provider.id,
            name: provider.name,
            trade: provider.trade,
            phone: provider.phone,
            email: provider.email,
          }))}
          materials={task.materials}
          estimatedMinutes={task.estimatedMinutes}
          assetName={completeProps.assetName}
          savedProduct={completeProps.savedProduct}
          isConditionTask={task.source === "condition"}
          hasPlan={task.planId !== null}
          blocked={task.blockedReason !== null}
          booked={task.serviceBookingId !== null}
          bookedVisit={task.booking?.providerId ? {
            id: task.booking.id,
            providerId: task.booking.providerId,
            status: task.booking.status,
            updatedAtMs: task.booking.updatedAtMs,
          } : null}
          canSnooze={canSnooze}
          canSnoozeToday={nowMs < instantOf(today, settings.deliveryTime, tz)}
          defaultProviderId={task.plan?.defaultProviderId ?? null}
          requiresProfessional={task.plan?.requiresProfessional ?? false}
        />
      ) : (
        <Panel title="Closure details">
          <p className="text-sm text-ink-2">
            {task.closedAtMs === null
              ? "No closing time recorded."
              : `Closed ${formatInstant(task.closedAtMs, tz)}.`}
          </p>
          {reason && <p className="mt-1 whitespace-pre-wrap text-sm text-ink-2">{reason}</p>}
          {task.status === "skipped" || task.status === "cancelled" ? (
            <div className="mt-3">
              {undoDetails}
              {review?.blocked === null && (
                <>
                  {successor && <p className="mb-2 text-sm text-ink-2">Reopening will cancel this follow-up.</p>}
                  <ReopenButton occurrenceId={task.id} expectedSuccessorId={successor?.id ?? null} />
                </>
              )}
            </div>
          ) : null}
        </Panel>
      )}
    </PageScroll>
      </TaskPhotoCatalog>
    </TaskReadingsProvider>
  );
}

function TaskEquipmentNotes({ notes, unitId }: {
  notes: FrozenProcedure["equipmentNotes"];
  unitId: string | null;
}) {
  if (!notes.length) return null;
  if (unitId === null) {
    return <Panel title="Equipment notes"><ProcedureEquipmentNotes notes={notes} /></Panel>;
  }

  const own = notes.filter(note => note.assetId === unitId);
  const models = notes.filter(note => note.assetId === null);
  const others = notes.filter(note => note.assetId !== null && note.assetId !== unitId);
  return (
    <Panel title="Equipment notes" bodyClassName="space-y-3 [overflow-wrap:anywhere]">
      {own.length > 0 && (
        <section>
          <h3 className="text-sm font-medium text-ink">This unit</h3>
          <ProcedureEquipmentNotes notes={own} />
        </section>
      )}
      {models.length > 0 && (
        <section>
          <h3 className="text-sm font-medium text-ink">Notes by model</h3>
          <ProcedureEquipmentNotes notes={models} />
        </section>
      )}
      {others.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer rounded py-3 text-accent-text md:py-1.5">
            Notes for other units ({others.length})
          </summary>
          <ProcedureEquipmentNotes notes={others} />
        </details>
      )}
    </Panel>
  );
}

/** How a schedule anchor came to be, in words — never phrased as if it were a completion. */
function anchorWording(source: string): string {
  switch (source) {
    case "completion":
      return "from the last recorded completion";
    case "baseline_exact":
      return "a starting point recorded at setup, not a logged completion";
    case "baseline_approx":
      return "an approximate starting point recorded at setup, not a logged completion";
    case "user_chosen":
      return "a start date chosen at setup";
    case "skipped_due_date":
      return "the due date of a task that was skipped";
    case "install_date":
      return "the equipment's installation date";
    default:
      return "no starting point";
  }
}
