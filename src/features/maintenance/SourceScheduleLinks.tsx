import Link from "next/link";
import type { readSourceSchedules } from "@/server/queries/maintenance/sourceSchedules";

type Schedule = ReturnType<typeof readSourceSchedules>[number];

function ScheduleLink({ plan }: { plan: Schedule }) {
  const page = plan.page === undefined ? null : plan.page === null ? "Whole file" : `Page ${plan.page}`;
  return (
    <Link href={{ pathname: `/plans/${plan.id}`, query: plan.needsSetup ? { view: "setup" } : undefined }} prefetch={false}
      className="flex min-h-11 flex-col justify-center py-1 text-accent-text hover:underline">
      <span className="font-medium">{plan.title}</span>
      <span className="text-xs text-ink-2">
        {[plan.target, plan.context, page, plan.recurrence, plan.paused ? "Paused" : "Active",
          plan.needsSetup ? "Set starting point" : null].filter(Boolean).join(" · ")}
      </span>
    </Link>
  );
}

export function SourceScheduleLinks({ schedules }: { schedules: Schedule[] }) {
  const row = (plan: Schedule) => <li key={plan.id}><ScheduleLink plan={plan} /></li>;
  return <>
    <ul>{schedules.slice(0, 2).map(row)}</ul>
    {schedules.length > 2 && <details>
      <summary className="cursor-pointer py-2 text-accent-text">
        {schedules.length - 2} more {schedules.length === 3 ? "schedule" : "schedules"}
      </summary>
      <ul>{schedules.slice(2).map(row)}</ul>
    </details>}
  </>;
}
