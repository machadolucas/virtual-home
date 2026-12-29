import { Relationships } from "./Relationships";
import { homeSystemExample } from "@/server/queries/assets/houseGroups";
import { homeEquipmentExample } from "@/server/queries/maintenance/homeConnections";
import { addDaysLocal, instantOf } from "@/domain/time";
import { TODAY_QUEUES, type TodayQueue } from "@/features/maintenance/todayFilters";
import type { Metadata } from "next";
import Link from "next/link";
import { ClipboardList, ListChecks } from "lucide-react";
import { requireSessionPage } from "@/server/auth/session";
import { Panel, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { groupToday, ownerBucketLabel } from "@/features/maintenance/grouping";
import { formatDate } from "@/features/maintenance/dueDate";
import { loadMembers, maintenanceContext, partnerOf } from "@/server/queries/maintenance/context";
import { manualReminderGroups } from "@/domain/notify/manualGroup";
import { countBellGroups } from "@/server/queries/settings/system";
import { countOpenAlerts } from "@/server/queries/notifications";
import { loadMaintenanceHealth } from "@/server/queries/maintenance/status";
import { loadPlansNeedingSetup, loadTodayWork } from "@/server/queries/maintenance/today";
import { HealthBanner } from "./HealthBanner";
import { TaskRow, TaskRows } from "./TaskRow";
import { WorkFilters } from "./WorkFilters";

export const metadata: Metadata = { title: "Today" };

/**
 * The one screen that answers "what needs doing?".
 *
 * Sections come from `groupToday` (a pure, tested function) rather than from inline filters, and
 * every count on this page is a count of real rows — there are no derived statistics, no
 * completion percentages and no streaks, because none of those would be honest with two people and
 * a house (`docs/ux.md` §5).
 */
export default async function TodayPage({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> } = {}) {
  const session = await requireSessionPage("/today");
  const viewerId = session.user.id;

  const { db, settings, today, tz, nowMs } = maintenanceContext(viewerId);
  const members = loadMembers(db);
  const partner = partnerOf(members, viewerId);
  const params = await searchParams ?? {};
  const rawQueue = typeof params.queue === "string" ? params.queue : "all";
  const queue: TodayQueue = TODAY_QUEUES.includes(rawQueue as TodayQueue) ? rawQueue as TodayQueue : "all";
  const mine = params.scope === "mine";
  const { counts, tasks, horizon } = loadTodayWork(db, today, viewerId, queue, mine);
  const visits = (queue === "all" || queue === "waiting" ? tasks : []).flatMap(task => {
    const booking = task.booking;
    if ((booking?.status !== "confirmed" && booking?.status !== "rescheduled") ||
      !booking.scheduledLocalDate || booking.scheduledLocalDate < today || booking.scheduledLocalDate > horizon) return [];
    return [{ task, date: booking.scheduledLocalDate, start: booking.scheduledStartMs ?? Number.MAX_SAFE_INTEGER }];
  }).sort((a, b) => a.date.localeCompare(b.date) || a.start - b.start);
  const scheduledIds = new Set(visits.map(visit => visit.task.id));
  const groups = groupToday(tasks.filter(task => !scheduledIds.has(task.id)), today, viewerId);
  const health = loadMaintenanceHealth(db, nowMs);
  const unseen = countBellGroups(db, true);
  const hasOlderAlerts = unseen === 0 && countOpenAlerts(db) > 0;
  const routines = manualReminderGroups(db, tasks.filter(task =>
    task.target?.kind === "asset" && !task.viewerSnoozedUntilMs && !task.missedSeriesDates.length &&
    !task.approximateAnchor && !task.procedureCounts && !task.booking && !task.blockedReason
  ).map(task => task.id));
  const needsSetup = loadPlansNeedingSetup(db);

  const rowProps = {
    today,
    tomorrowReminderMs: instantOf(addDaysLocal(today, 1), settings.deliveryTime, tz),
    tz,
    members,
    viewerId,
    maxPostponeDays: settings.maxPostponeDays,
  };

  const attentionBuckets = [
    { bucket: "mine" as const, tasks: groups.needsAttention.mine },
    { bucket: "shared" as const, tasks: groups.needsAttention.shared },
    { bucket: "partner" as const, tasks: groups.needsAttention.partner },
  ].filter((group) => group.tasks.length > 0);

  return (
    <PageScroll>
      <PageHeader
        eyebrow="Household"
        title="Today"
        description={formatDate(today)}
        actions={
          <>
            <Link href="/tasks/new" className={buttonClasses({ variant: "primary", size: "sm" })}>
              Add work
            </Link>
            <Link href="/procedures" className={buttonClasses({ variant: "ghost", size: "sm" })}>
              Procedures
            </Link>
          </>
        }
      />

      <HealthBanner health={health} tz={tz} />
      {unseen > 0 ? (
        <section aria-label="Household alerts" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface px-4 py-2">
          <h2 className="text-sm font-semibold text-ink">
            <Link href="/notifications" className="text-accent-text hover:underline">
              {unseen} unseen household {unseen === 1 ? "update" : "updates"}
            </Link>
          </h2>
          <Link href="/notifications?includeAcknowledged=1" className={buttonClasses({ variant: "secondary", size: "sm" })}>
            Review all open alerts
          </Link>
        </section>
      ) : null}
      <Relationships example={homeEquipmentExample(db)} group={homeSystemExample(db)} />
      <WorkFilters queue={queue} mine={mine} counts={counts} horizon={horizon} />

      {attentionBuckets.length > 0 ? (
        <Panel
          title="Needs attention"
          subtitle="Overdue or due today."
          flush
          footer={`${attentionBuckets.reduce((sum, group) => sum + group.tasks.length, 0)} open`}
        >
          {attentionBuckets.map((group) => (
            <section key={group.bucket}>
              <h3 className="border-b border-line bg-surface-2 px-4 py-1.5 text-xs font-semibold uppercase tracking-[0.06em] text-ink-3">
                {ownerBucketLabel(group.bucket, partner?.name ?? null)}
              </h3>
              <TaskRows tasks={group.tasks} routines={routines} {...rowProps} />
            </section>
          ))}
        </Panel>
      ) : null}

      {visits.length > 0 && (
        <Panel title="Scheduled visits" subtitle="Agreed appointments in the next 30 days, earliest first." flush>
          <ul>{visits.map(({ task }) => <TaskRow key={task.id} task={task} {...rowProps} compact visit />)}</ul>
        </Panel>
      )}

      {groups.ready.length > 0 ? (
        <Panel title="Ready to do" subtitle="Due inside the next seven days, nothing in the way." flush>
          <TaskRows tasks={groups.ready} routines={routines} {...rowProps} />
        </Panel>
      ) : null}

      {groups.condition.length > 0 ? (
        <Panel
          title="Condition alerts"
          subtitle="Raised by a Home Assistant reading crossing its threshold. A reading recovering is not proof that anything was fixed."
          flush
        >
          <ul>
            {groups.condition.map((task) => (
              <TaskRow key={task.id} task={task} {...rowProps} />
            ))}
          </ul>
        </Panel>
      ) : null}

      {groups.blocked.length > 0 ? (
        <Panel
          title="Blocked / waiting"
          subtitle="Waiting on a part or on a professional. Reminders keep running, because waiting is not doing."
          flush
        >
          <ul>
            {groups.blocked.map((task) => (
              <TaskRow key={task.id} task={task} {...rowProps} />
            ))}
          </ul>
        </Panel>
      ) : null}

      {groups.upcoming.length > 0 ? (
        <Panel
          title="Upcoming 30 days"
          subtitle="Nothing to do yet — just so it is not a surprise."
          flush
        >
          <TaskRows tasks={groups.upcoming} routines={routines} {...rowProps} compact />
        </Panel>
      ) : null}

      {groups.later.length > 0 && (
        <Panel title="Later work" subtitle={`Due after ${formatDate(horizon)}.`} flush>
          <TaskRows tasks={groups.later} routines={routines} {...rowProps} compact />
        </Panel>
      )}

      {needsSetup.length > 0 ? (
        <Panel
          title="Plans waiting for a starting point"
          subtitle="Choose a starting date to begin scheduling work."
          flush
        >
          <ul>
            {needsSetup.map((plan) => (
              <li
                key={plan.id}
                className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 last:border-b-0"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-ink">{plan.title}</p>
                  <p className="text-xs text-ink-3">
                    {plan.target === null ? "No target" : plan.target.name}
                  </p>
                </div>
                <Link
                  href={{ pathname: `/plans/${plan.id}`, query: { view: "setup" } }}
                  className={buttonClasses({ variant: "secondary", size: "sm" })}
                >
                  Set the starting point
                </Link>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {hasOlderAlerts && <section aria-label="Household alerts" className="text-xs">
        <Link href="/notifications?includeAcknowledged=1" className="text-ink-3 hover:underline">Review all open alerts</Link>
      </section>}
      <p className="flex flex-wrap items-center gap-3 text-xs text-ink-3">
        <ListChecks aria-hidden="true" className="size-3.5" />
        <span>
          Completed work stays in your history.
        </span>
        <Link
          href="/history"
          className="inline-flex items-center gap-1 text-accent-text hover:underline"
        >
          <ClipboardList aria-hidden="true" className="size-3.5" />
          What was actually done
        </Link>
      </p>

    </PageScroll>
  );
}
