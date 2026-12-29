import Link from "next/link";
import { BookOpen, CalendarClock } from "lucide-react";
import type { Db } from "@/db/client";
import { EquipmentCareDetails, EquipmentCareSetup } from "./EquipmentCareSetup";
import { type equipmentCare, reviewedManualOptions, matchingScheduleUnits, MAX_MANUAL_PLANS } from "@/server/documents/equipmentCare";
import { ReminderReview } from "@/features/documents/FileScheduleAction";
import { citedFileHref } from "@/features/maintenance/fileScheduleSource";

export function EquipmentManualCare({ db, accountId, unitId, today, nowMs, tz, care }: {
  care: ReturnType<typeof equipmentCare>;
  db: Db; accountId: string; unitId: string; today: string; nowMs: number; tz: string;
}) {
  const { items, partial } = care;
  if (!items.length) return null;
  const offers = reviewedManualOptions(db, items, unitId, today, nowMs, tz);
  const existing = partial ? [] : reviewedManualOptions(db, items, unitId, today, nowMs, tz, true);
  const matches = partial ? [] : matchingScheduleUnits(db, unitId, [...offers, ...existing]);
  const later = existing.filter(offer => matches.some(unit => unit.keys.includes(offer.choices[0]!.key)));
  return <li className="min-w-0 max-w-3xl text-sm [overflow-wrap:anywhere]">
    <EquipmentCareDetails>
      <summary className="cursor-pointer py-3 font-medium text-accent-text">
        <CalendarClock className="mr-1 inline size-4" aria-hidden="true" />
        {items.length} {items.length === 1 ? "maintenance suggestion" : "maintenance suggestions"}
      </summary>
      {partial && <p className="py-2 text-xs text-ink-2">Some pages or manuals were skipped. Open each file for more.</p>}
      <EquipmentCareSetup key={accountId + ":" + unitId} accountId={accountId} unitId={unitId} today={today} partial={partial}
        offers={offers} later={later} matches={matches} maxPlans={MAX_MANUAL_PLANS} omitted={items.some(item => item.conflict || item.existing.length > 0)}>
      <ul className="divide-y divide-line border-t border-line">
        {items.map(({ reminder, sources, conflict, existing }) => (
          <li key={reminder.text} className="py-1 [&>div]:px-0 [&>a]:px-0">
            {conflict ? <p className="pt-2"><strong>{reminder.text}</strong> · Instructions differ. Compare the pages before choosing an interval.</p>
              : existing.some(plan => plan.matches) ? <p className="pt-2">{reminder.instruction}</p>
              : <ReminderReview source={{ accountId, fileId: sources[0]!.id, page: sources[0]!.page }} equipmentId={unitId} reminder={reminder} />}
            {existing.map(plan => <Link key={plan.id} href={`/plans/${plan.id}`} scroll={false} prefetch={false}
              className="flex min-h-11 items-center text-sm text-accent-text underline md:min-h-8">
              {plan.paused ? "Paused schedule" : "Existing schedule"} · {plan.rule}
            </Link>)}
            {[...new Map(sources.map(file => [file.id, file.name]))].map(([id, name]) =>
              <div key={id} className="flex flex-wrap items-center gap-x-1 text-xs text-ink-2">
                <BookOpen className="mr-1 size-3.5" aria-hidden="true" />
                <span className="min-w-0 max-w-[calc(100%-1.5rem)]">{name}</span>
                {sources.filter(file => file.id === id).map(({ page }) =>
                  <Link key={page} href={citedFileHref(id, page, unitId)} aria-label={`${name} · page ${page}`}
                    scroll={false} prefetch={false}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded px-1 text-accent-text underline underline-offset-2 hover:bg-surface md:min-h-8">
                    Page {page}
                  </Link>)}
              </div>)}
          </li>
        ))}
      </ul>
      </EquipmentCareSetup>
    </EquipmentCareDetails>
  </li>;
}
