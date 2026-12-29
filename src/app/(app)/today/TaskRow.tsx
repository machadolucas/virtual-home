import type { Route } from "next";
import Link from "next/link";
import { TargetName } from "@/features/maintenance/TargetName";
import { BatteryLow, CalendarClock, ChevronRight, HardHat, MapPin } from "lucide-react";
import { Avatar, Badge, StatusDot } from "@/ui";
import { addDaysLocal, localTimeOf, type LocalDate } from "@/domain/time";
import {
  relativeDue,
  describeWindow,
  formatDate,
  formatInstant,
  formatMinutes,
  occurrenceStatusKind,
} from "@/features/maintenance/dueDate";
import { bookingDateText, BOOKING_STATUS_PREFIX } from "@/features/maintenance/bookingSummary";
import { canRecordFromToday } from "@/features/maintenance/grouping";
import { TaskQuickActions } from "@/features/maintenance/TaskActions";
import { ProcedureResume } from "@/features/maintenance/ProcedureResume";
import type { TaskRow as TaskRowData } from "@/server/queries/maintenance/today";
import type { HouseholdMember } from "@/server/queries/maintenance/context";

const PRIORITY_LABEL = {
  urgent: "Urgent",
  high: "High",
  normal: null,
  low: "Low",
} as const;

export interface TaskRowProps {
  task: TaskRowData;
  tomorrowReminderMs: number;
  today: LocalDate;
  tz: string;
  members: readonly HouseholdMember[];
  viewerId: string;
  maxPostponeDays: number;
  /** Rows in "Upcoming" get quieter chrome and no quick actions. */
  compact?: boolean;
  visit?: boolean;
  showUnit?: boolean;
}

/**
 * One task, on Today.
 *
 * The row carries five things and no more: what it is, what it is attached to, when it is due (in
 * both relative and absolute wording, because "in 12 days" and "20 Sep" answer different
 * questions), who owns it, and the two actions that do not require a decision.
 */
export function TaskRow({
  task,
  today,
  tomorrowReminderMs,
  tz,
  members,
  viewerId,
  maxPostponeDays,
  compact = false,
  visit = false,
  showUnit = false,
}: TaskRowProps) {
  const title = showUnit ? [task.title, task.target?.name, task.target?.context].filter(Boolean).join(" · ") : task.title;
  const kind = occurrenceStatusKind(task, today);
  const timing = relativeDue(task.dueDate, today, { approximate: task.approximateAnchor });
  const assignees =
    task.assignmentMode === "shared"
      ? members
      : members.filter((member) => member.id === task.assigneeUserId);
  const window = describeWindow(task.windowStartDate, task.windowEndDate, today);
  const priority = PRIORITY_LABEL[task.priority];
  const canSnooze =
    (task.assignmentMode === "shared" || task.assigneeUserId === viewerId || task.assigneeUserId === null) &&
    (task.viewerSnoozedUntilMs === null || task.viewerSnoozedUntilMs < tomorrowReminderMs);

  const bookingDate = task.booking === null ? null : bookingDateText(task.booking.status, task.booking.scheduledLocalDate);

  const booking = task.booking;
  const bookingSummary = booking && (
    <p className={visit ? "vh-tnum mt-1 text-sm font-medium text-ink" : "mt-1 text-xs text-blocked"}>
      {visit && booking.scheduledLocalDate === today && <span className="mr-2 font-semibold text-accent-text">Today</span>}
      {BOOKING_STATUS_PREFIX[booking.status]} {booking.providerName}
      {bookingDate === null ? "" : ` · ${bookingDate}`}
      {booking.scheduledStartMs == null ? "" : ` · ${localTimeOf(booking.scheduledStartMs, tz)}`}
      {booking.scheduledEndMs == null ? "" : `–${localTimeOf(booking.scheduledEndMs, tz)}`}
      {booking.windowNote === null ? "" : `, ${booking.windowNote}`}
      {!visit && " · Work still open"}
    </p>
  );

  return (
    <li className="flex flex-col gap-2 border-b border-line px-4 py-3 last:border-b-0">
      <div className="flex items-start gap-3">
        {visit ? <CalendarClock className="mt-1 size-4 shrink-0 text-accent-text" aria-hidden="true" /> : <StatusDot kind={kind} label={null} className="mt-1" />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <Link
              href={`/tasks/${task.id}`}
              className="text-sm font-medium text-ink hover:text-accent-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              aria-label={showUnit ? title : undefined}
            >
              {task.title}
            </Link>
            {priority !== null ? (
              <Badge tone={task.priority === "low" ? "neutral" : "due"} icon={null} size="sm">
                {priority}
              </Badge>
            ) : null}
            {task.source === "condition" ? (
              <Badge tone="blocked" icon={<BatteryLow aria-hidden="true" />} size="sm">
                Condition alert
              </Badge>
            ) : null}
            {task.requiresProfessional ? (
              <Badge tone="neutral" icon={<HardHat aria-hidden="true" />} size="sm">
                Professional
              </Badge>
            ) : null}
          </div>

          {visit && bookingSummary}
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-3">
            {task.target === null ? (
              <span>No target recorded</span>
            ) : (
              <>
                <TargetName target={task.target} condition={task.source === "condition"} inList />
                {task.target.context !== null ? <span>{task.target.context}</span> : null}
                {task.target.locatable ? (
                  <Link
                    href={(task.target.locateHref) as Route}
                    className="inline-flex items-center gap-1 text-accent-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    <MapPin aria-hidden="true" className="size-3" />
                    {task.target.locateLabel ?? "Locate"}
                  </Link>
                ) : null}
              </>
            )}
          </p>

          <p className="vh-tnum mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
            {!visit && timing && <span className={kind === "overdue" ? "font-medium text-overdue" : "text-ink-2"}>{timing}</span>}
            <time className="text-ink-3" dateTime={task.dueDate}>{visit ? "Task due " : !timing && "Due "}{formatDate(task.dueDate)}</time>
            {task.originalDueDate !== task.dueDate ? (
              <span className="text-ink-3">originally {formatDate(task.originalDueDate)}</span>
            ) : null}
            {formatMinutes(task.estimatedMinutes) !== null ? (
              <span className="text-ink-3">{formatMinutes(task.estimatedMinutes)}</span>
            ) : null}
          </p>

          {window !== null ? (
            <p className="mt-1 text-xs text-ink-3">
              Window {window.label}
              {window.closed ? " — the window has closed; completing it late still counts." : ""}
            </p>
          ) : null}

          {task.blockedReason !== null ? (
            <p className="mt-1 text-xs text-blocked">Waiting: {task.blockedReason}</p>
          ) : null}

          {!visit && bookingSummary}

          {task.condition !== null ? (
            <p className="vh-tnum mt-1 text-xs text-ink-3">
              {task.condition.latestValid && task.condition.latestValue !== null
                ? `Latest reading ${task.condition.latestValue} %`
                : "No usable reading"}
              {task.condition.thresholdPct === null
                ? ""
                : ` · threshold ${task.condition.thresholdPct} %`}
              {task.condition.stale ? " · reading is stale" : ""}
              {task.condition.recovered ? " · reading recovered, still open" : ""}
            </p>
          ) : null}

          {task.missedSeriesDates.length > 0 ? (
            <p className="mt-1 text-xs text-ink-3">
              {task.missedSeriesDates.length} scheduled{" "}
              {task.missedSeriesDates.length === 1 ? "date" : "dates"} passed while this stayed open
              ({task.missedSeriesDates.map((date) => formatDate(date)).join(", ")}). No work was
              recorded for them.
            </p>
          ) : null}

          {task.viewerSnoozedUntilMs !== null ? (
            <p className="mt-1 text-xs text-ink-3">
              Your reminder is snoozed until {formatInstant(task.viewerSnoozedUntilMs, tz)}.
            </p>
          ) : null}
          {task.procedureCounts !== undefined &&
            <ProcedureResume id={task.id} title={task.title} initial={task.procedureCounts} />}
        </div>

        {assignees.length > 0 ? (
          <div className="flex shrink-0 items-center gap-1">
            {assignees.map((member) => (
              <Avatar
                key={member.id}
                name={member.name}
                color={member.displayColor}
                size="sm"
                labelled
              />
            ))}
          </div>
        ) : null}
      </div>

      {compact ? null : (
        <div className="pl-8">
          <TaskQuickActions
            canRecord={canRecordFromToday(task, today)}
            occurrenceId={task.id}
            title={title}
            dueDate={task.dueDate}
            originalDueDate={task.originalDueDate}
            today={today}
            limitDate={addDaysLocal(task.originalDueDate, maxPostponeDays)}
            canSnooze={canSnooze}
          />
        </div>
      )}
    </li>
  );
}

/** Keep the first task's place in the queue. Every unit still has its own record. */
export function TaskRows({ tasks, routines, ...props }: Omit<TaskRowProps, "task"> & {
  tasks: readonly TaskRowData[];
  routines: ReadonlyMap<string, string>;
}) {
  const sets = new Map<string, TaskRowData[]>();
  for (const task of tasks) {
    const key = routines.get(task.id) ?? task.id;
    const set = sets.get(key);
    if (set) set.push(task);
    else sets.set(key, [task]);
  }
  return <ul>{Array.from(sets, ([key, rows]) => {
    const first = rows[0]!;
    if (rows.length === 1) return <TaskRow key={key} task={first} {...props} />;
    const places = new Map<string, number>();
    for (const { target } of rows) {
      const label = target?.placeName || target?.name;
      if (label) places.set(label, (places.get(label) ?? 0) + 1);
    }
    const preview = [...places].slice(0, 3).map(([label, count]) => count > 1 ? `${label} × ${count}` : label);
    if (places.size > 3) preview.push(`+${places.size - 3} more`);
    const assignees = first.assignmentMode === "shared" ? props.members :
      props.members.filter(member => member.id === first.assigneeUserId);
    return (
      <li key={key} className="border-b border-line last:border-b-0">
        <details className="group">
          <summary className="flex cursor-pointer list-none items-start gap-3 px-4 py-3 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
            <ChevronRight className="mt-0.5 size-4 shrink-0 text-accent-text group-open:rotate-90" aria-hidden="true" />
            <span className="min-w-0 flex-1 text-sm wrap-anywhere">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-medium">{first.title}</span>
                <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs font-medium">{rows.length} units</span>
              </span>
              <span className="mt-1 block text-xs text-ink-2">{preview.join(" · ")}</span>
              <span className={first.dueDate < props.today ? "text-xs font-medium text-overdue" : "text-xs text-ink-3"}>
                {relativeDue(first.dueDate, props.today) || "Due"} · {formatDate(first.dueDate)}
              </span>
            </span>
            <span className="flex shrink-0 gap-1">
              {assignees.map(member => <Avatar key={member.id} name={member.name} color={member.displayColor} size="sm" labelled />)}
            </span>
          </summary>
          <p className="border-y border-line bg-surface-2 px-4 py-2 text-xs text-ink-2">
            Each unit has its own schedule. Record work only for the ones you finish.
          </p>
          <ul>{rows.map(task => <TaskRow key={task.id} task={task} {...props} showUnit />)}</ul>
        </details>
      </li>
    );
  })}</ul>;
}
