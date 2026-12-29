import Link from "next/link";
import { useState, type ReactNode } from "react";
import type { MemberWork, SystemWork } from "@/server/queries/maintenance/systemWork";
import { buttonClasses } from "@/ui";
import { equipmentPlace } from "./place";

function WorkList({ label, rows }: { label: string; rows: ReactNode[] }) {
  if (!rows.length) return null;
  return (
    <div className="min-w-0">
      <h3 className="text-xs font-medium text-ink-3">{label} ({rows.length})</h3>
      <ul>{rows.slice(0, 2)}</ul>
      {rows.length > 2 && (
        <details>
          <summary className="cursor-pointer py-3 text-accent-text">Show {rows.length - 2} more</summary>
          <ul>{rows.slice(2)}</ul>
        </details>
      )}
    </div>
  );
}

const workLink = "flex min-h-11 flex-col justify-center py-1 text-accent-text hover:underline";

export function EquipmentWork({ work, overview }: { work: MemberWork; overview?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const { tasks, attention } = work;
  const note = attention > 0 ? ` · ${attention} ${attention === 1 ? "needs" : "need"} attention` : "";
  if (overview) return <span>Equipment work · {tasks.length} open{note}</span>;
  return (
    <section aria-label="Equipment work" className="mb-3 border-b border-line text-sm [overflow-wrap:anywhere]">
      <details onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary className="min-h-11 cursor-pointer py-3 font-medium text-accent-text">
          Equipment work ({tasks.length}){note}
        </summary>
        {expanded && <ul className="grid gap-x-4 gap-y-1 pb-3 sm:grid-cols-2">
          {tasks.map(({ id, title, member, detail, attention }) => (
            <li key={id} className="min-w-0">
              <Link href={`/tasks/${id}`} prefetch={false} scroll={false} className={workLink}>
                <span>{title}</span>
                <span className="text-xs leading-5 text-ink-2">{member.assetName} · {equipmentPlace(member)}</span>
                <span className={attention ? "text-xs font-medium text-ink" : "text-xs text-ink-2"}>{detail}</span>
              </Link>
            </li>
          ))}
        </ul>}
      </details>
    </section>
  );
}

export function SystemMaintenance({ systemId, active, work }: {
  systemId: string;
  active: boolean;
  work: SystemWork;
}) {
  const id = encodeURIComponent(systemId);
  return (
    <section aria-label="Work for the whole system" className="mb-3 border-b border-line pb-3 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 className="font-medium">Whole system</h3>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {active && <>
            <Link href={`/tasks/new?system=${id}`} scroll={false} prefetch={false}
              className={`${buttonClasses({ variant: "primary" })} min-h-11 sm:min-h-9`}>
              Add work
            </Link>
            <Link href={`/plans/new?system=${id}`} scroll={false} prefetch={false} className={workLink}>
              Schedule maintenance
            </Link>
          </>}
          <Link href={`/history?target=system:${id}`} prefetch={false} className={workLink}>
            History
          </Link>
        </div>
      </div>
      {work.tasks.length + work.schedules.length > 0 && (
        <div className="mt-2 grid gap-2 sm:grid-cols-2 sm:gap-4">
          <WorkList label="Open tasks" rows={work.tasks.map(task => (
            <li key={task.id}>
              <Link href={`/tasks/${task.id}`} prefetch={false} scroll={false} className={workLink}>
                <span>{task.title}</span>
                <span className="text-xs text-ink-2">{task.due}</span>
              </Link>
            </li>
          ))} />
          <WorkList label="Schedules" rows={work.schedules.map(plan => (
            <li key={plan.id}>
              <Link href={{ pathname: `/plans/${plan.id}`, query: plan.needsSetup ? { view: "setup" } : undefined }}
                prefetch={false} scroll={false} className={workLink}>
                <span>{plan.title}</span>
                <span className="text-xs text-ink-2">
                  {[plan.recurrence, plan.paused ? "Paused" : "Active", plan.needsSetup && "Set starting point"].filter(Boolean).join(" · ")}
                </span>
              </Link>
            </li>
          ))} />
        </div>
      )}
    </section>
  );
}
