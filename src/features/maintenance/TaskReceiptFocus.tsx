"use client";

import { useLayoutEffect, useRef } from "react";
import { useRecordActivity } from "@/features/records/RecordActivity";

/** When the task's action bar disappears, hand its place in the reading order to the receipt. */
export function TaskReceiptFocus({ completionId }: { completionId: string | null }) {
  const active = useRecordActivity();
  const previous = useRef(completionId);
  useLayoutEffect(() => {
    const changed = previous.current !== completionId;
    previous.current = completionId;
    if (!active || !completionId) return;
    const id = `completion-${completionId}`;
    if (!changed && location.hash !== `#${id}`) return;
    const receipt = document.getElementById(id);
    const scroller = receipt?.closest<HTMLElement>("[data-page-scroll]");
    if (!receipt || !scroller) return;
    // Hand off focus as the new record is committed. A later animation frame could steal focus
    // from a member who has already tabbed to Close or another action on the finished task.
    receipt.focus({ preventScroll: true });
    if (changed) scroller.scrollTop = 0;
    else scroller.scrollTop += receipt.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }, [active, completionId]);
  return null;
}
