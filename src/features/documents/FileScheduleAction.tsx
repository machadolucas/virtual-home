"use client";
import Link from "next/link";
import { useRef, useSyncExternalStore } from "react";
import { intervalForExcerpt } from "@/features/maintenance/excerptInterval";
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
  const href = fileScheduleHref(source.fileId, source.page);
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
