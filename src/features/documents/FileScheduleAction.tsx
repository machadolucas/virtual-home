"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMemo, useRef, useSyncExternalStore } from "react";
import { intervalForExcerpt, manualReminders, type ManualReminder } from "@/features/maintenance/excerptInterval";
import { CalendarClock } from "lucide-react";
import { describeInterval } from "@/features/maintenance/schedule";
import { fileScheduleHref } from "@/features/maintenance/fileScheduleSource";
import { excerptTitle, SCHEDULE_TITLE_LIMIT, useScheduleExcerpt, type ScheduleExcerptSource } from "@/features/maintenance/ScheduleExcerpt";

const empty = () => "";
const noSubscription = () => () => {};
function watchSelection(notify: () => void) {
  document.addEventListener("selectionchange", notify);
  return () => document.removeEventListener("selectionchange", notify);
}

export function FileScheduleAction({ source, readSelection, passage, pageText }: {
  source: ScheduleExcerptSource; readSelection?: () => string; passage?: string; pageText?: string;
}) {
  const pending = useScheduleExcerpt();
  const native = useSyncExternalStore(readSelection ? watchSelection : noSubscription, readSelection ?? empty, empty);
  const selected = excerptTitle(passage ?? native);
  const tooLong = selected.length > SCHEDULE_TITLE_LIMIT;
  const href = fileScheduleHref(source.fileId, source.page, useSearchParams().getAll("fromEquipment"));
  const pressed = useRef<string | null>(null);
  const activated = useRef("");
  const hint = <span className="text-sm text-ink-2">Select up to {SCHEDULE_TITLE_LIMIT} characters for the schedule title.</span>;

  // The text box already has a schedule link in the page toolbar when no words are selected.
  if (passage !== undefined && (!selected || tooLong)) return tooLong ? hint : null;
  const label = selected && !tooLong ? "Schedule selected text" : "Schedule maintenance";
  return <>
    <Link href={href} scroll={false} aria-label={label === "Schedule maintenance" ? `${label} from this ${source.page === null ? "file" : "page"}` : undefined}
      className="inline-flex min-h-11 items-center rounded px-1 text-[0.8125rem] font-medium text-accent-text underline md:min-h-8"
      onPointerDown={event => {
        pressed.current = event.button === 0 ? excerptTitle(readSelection?.() ?? passage ?? "") : null;
      }}
      onPointerCancel={() => { pressed.current = null; }}
      onClick={event => {
        activated.current = event.detail > 0 && pressed.current !== null ? pressed.current : selected;
        pressed.current = null;
      }}
      onNavigate={() => {
        const text = activated.current;
        activated.current = "";
        pending?.offer(text && text.length <= SCHEDULE_TITLE_LIMIT
          ? { ...source, text, interval: intervalForExcerpt(text, pageText), origin: location.pathname + location.search, destination: href } : null);
      }}>
      {label}
    </Link>
    {tooLong && hint}
  </>;
}

/** PDF and recognition share one affordance. Prefer embedded text when it contains a match. */
export function PageReminders({ source, nativeText, recognizedText }: {
  source: ScheduleExcerptSource; nativeText?: string; recognizedText?: string;
}) {
  const pending = useScheduleExcerpt();
  const native = useMemo(() => manualReminders(nativeText ?? ""), [nativeText]);
  const suggestions = useMemo(() => native.length ? native : manualReminders(recognizedText ?? ""), [native, recognizedText]);
  if (!pending || !suggestions.length) return null;
  return (
    <details className="min-w-0 text-sm open:basis-full">
      <summary className="w-fit cursor-pointer py-2 font-medium text-accent-text">
        <CalendarClock className="mr-1 inline size-4" aria-hidden="true" />
        {suggestions.length === 1 ? "1 suggested reminder" : `${suggestions.length} suggested reminders`}
      </summary>
      <div className="space-y-1 rounded-lg border border-line p-2">
        <p className="px-2 text-xs text-ink-2">{native.length ? "From this page" : "From recognized text · Check against the original"}</p>
        <ul className="max-h-48 divide-y divide-line overflow-y-auto">
          {suggestions.map(reminder => (
            <li key={reminder.text}><ReminderReview source={source} reminder={reminder} /></li>
          ))}
        </ul>
      </div>
    </details>
  );
}

export function ReminderReview({ source, reminder, equipmentId }: {
  source: ScheduleExcerptSource; reminder: ManualReminder; equipmentId?: string;
}) {
  const pending = useScheduleExcerpt();
  const params = useSearchParams();
  const href = fileScheduleHref(source.fileId, source.page, equipmentId ? [equipmentId] : params.getAll("fromEquipment"));
  if (!pending) return null;
  const { text, interval, instruction, choices } = reminder;
  const offer = (choice: typeof interval) => pending.offer({ ...source, text, interval: choice, reminder: true,
    origin: location.pathname + location.search, destination: href });
  if (choices) return <div className="space-y-2 px-2 py-2">
    <p>{instruction}</p>
    <p className="text-xs text-ink-2">{choices.length > 1 ? "Choose an interval to review" : "Approximate interval · Check the original before saving"}</p>
    <div className="flex flex-wrap gap-2">
      {choices.map(choice => <Link key={choice.every} href={href} scroll={false} prefetch={false}
        className="inline-flex min-h-11 items-center rounded-md border border-line px-3 font-medium text-accent-text hover:bg-surface-2"
        onNavigate={() => offer(choice)}>
        Review {describeInterval(choice.every, choice.unit)}
      </Link>)}
    </div>
  </div>;
  return <Link href={href} scroll={false} prefetch={false}
    className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded px-2 py-2 hover:bg-surface-2"
    onNavigate={() => offer(interval)}>
    <span className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere]">{instruction}</span>
    <span className="font-medium text-accent-text underline">Review schedule</span>
  </Link>;
}
