import type { Route } from "next";
import Link from "next/link";
import { CalendarCheck } from "lucide-react";
import { EmptyState, buttonClasses } from "@/ui";
import { formatDate } from "@/features/maintenance/dueDate";
import { QUEUE_LABELS, TODAY_QUEUES, type TodayQueue } from "@/features/maintenance/todayFilters";

const href = (queue: TodayQueue, mine: boolean) => `/today?queue=${queue}&scope=${mine ? "mine" : "all"}` as Route;

export function WorkFilters({ queue, mine, counts, horizon }: {
  queue: TodayQueue; mine: boolean; counts: Record<TodayQueue, number>; horizon: string;
}) {
  const overviewEmpty = queue === "all" && !mine;
  const laterHelp = `Later lists open work due after ${formatDate(horizon)}.`;
  return <>
    <section aria-label="Work filters" id="work" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="work-queue" tabIndex={-1} className="scroll-mt-3 text-lg font-semibold">Work queue</h2>
        <nav aria-label="Whose work" className="flex gap-2">
          {[{ label: "Everyone", mine: false }, { label: "Mine and shared", mine: true }].map(item => (
            <Link key={item.label} href={href(queue, item.mine)} aria-current={mine === item.mine ? "page" : undefined}
              className={buttonClasses({ variant: mine === item.mine ? "secondary" : "ghost", size: "sm" })}>{item.label}</Link>
          ))}
        </nav>
      </div>
      <nav aria-label="Work status" className="flex flex-wrap gap-2">
        {TODAY_QUEUES.filter(item => item !== "later" || counts.later > 0 || queue === "later").map(item => (
          <Link key={item} href={href(item, mine)} aria-current={queue === item ? "page" : undefined}
            className={buttonClasses({ variant: queue === item ? "secondary" : "ghost", size: "sm" })}>
            {QUEUE_LABELS[item]} <span className="text-ink-3">{counts[item]}</span>
          </Link>
        ))}
      </nav>
    </section>
    {counts[queue] === 0 && <EmptyState
      icon={<CalendarCheck />}
      title={overviewEmpty ? "Nothing due in the next 30 days" : queue === "later" ? "No later work" : "No work matches these filters"}
      description={queue === "later" || (queue === "all" && counts.later > 0) ? laterHelp :
        queue === "all" && counts.waiting > 0 ? "Waiting includes work scheduled further ahead." : undefined}
      actions={queue !== "all" && counts.all > 0 && (
        <Link href={href("all", mine)} className={buttonClasses({ variant: "secondary" })}>Show overview</Link>
      )}
    />}
  </>;
}
