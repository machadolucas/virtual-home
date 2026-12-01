"use client";

import { useEffect, useRef } from "react";
import { useRecordActivity } from "@/features/records/RecordActivity";

/** When the task's action bar disappears, hand its place in the reading order to the receipt. */
export function TaskReceiptFocus({ completionId }: { completionId: string | null }) {
  const active = useRecordActivity();
  const previous = useRef(completionId);
  useEffect(() => {
    const changed = previous.current !== completionId;
    previous.current = completionId;
    if (!active || !completionId) return;
    const id = `completion-${completionId}`;
    if (!changed && location.hash !== `#${id}`) return;
    const frame = requestAnimationFrame(() => {
      const receipt = document.getElementById(id);
      const scroller = receipt?.closest<HTMLElement>("[data-page-scroll]");
      if (!receipt || !scroller) return;
      receipt.focus({ preventScroll: true });
      // Scrolling the document would move the sheet's Close button offscreen on phones.
      if (changed) scroller.scrollTop = 0;
      else scroller.scrollTop += receipt.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    });
    return () => cancelAnimationFrame(frame);
  }, [active, completionId]);
  return null;
}
