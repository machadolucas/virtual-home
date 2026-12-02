"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useRecordActivity } from "@/features/records/RecordActivity";

/** Wait for the sheet's focus trap, then reveal this exact lot in its own scroll container. */
export function SupplyLots({ selectedId, children }: { selectedId?: string; children: ReactNode }) {
  const active = useRecordActivity();
  const list = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    if (!active || !selectedId) return;
    const row = list.current?.querySelector<HTMLElement>(`[data-lot-id="${CSS.escape(selectedId)}"]`);
    const scroller = row?.closest<HTMLElement>("[data-page-scroll]");
    if (!row || !scroller) return;
    const reveal = () => {
      if (!row.getClientRects().length) return false;
      row.focus({ preventScroll: true });
      scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
      return true;
    };
    if (reveal()) return;
    // A retained body may still be parked when the new sheet starts opening.
    const observer = new ResizeObserver(() => { if (reveal()) observer.disconnect(); });
    observer.observe(row);
    return () => observer.disconnect();
  }, [active, selectedId]);
  return <ul ref={list} className="flex list-none flex-col divide-y divide-line">{children}</ul>;
}
