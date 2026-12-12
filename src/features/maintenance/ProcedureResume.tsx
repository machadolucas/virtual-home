"use client";

import Link from "next/link";
import { ListChecks } from "lucide-react";
import { useEffect, useState } from "react";
import type { ProcedureCounts } from "./progress";

// The task sheet keeps Today mounted behind it. Pass only committed counts back to that
// row so closing the sheet works without refreshing the editor after every check.
const listeners = new Map<string, Set<(counts: ProcedureCounts | null) => void>>();

export function updateProcedureCounts(id: string, counts: ProcedureCounts | null) {
  listeners.get(id)?.forEach(listener => listener(counts));
}

export function ProcedureResume({ id, title, initial }: {
  id: string; title: string; initial: ProcedureCounts | null;
}) {
  const [counts, setCounts] = useState(initial);
  const [previous, setPrevious] = useState(initial);
  if (previous !== initial) {
    setPrevious(initial);
    setCounts(initial);
  }
  useEffect(() => {
    const group = listeners.get(id) ?? new Set<(counts: ProcedureCounts | null) => void>();
    group.add(setCounts);
    listeners.set(id, group);
    return () => {
      group.delete(setCounts);
      if (!group.size) listeners.delete(id);
    };
  }, [id]);

  if (!counts) return null;
  const { done, skipped, total, openChecks } = counts;
  const next = done + skipped < total;
  const label = next ? "Continue instructions" : openChecks ? "Review checks" : "Review instructions";
  const detail = [
    total ? `${done} of ${total} steps done` : null,
    skipped ? `${skipped} skipped` : null,
    openChecks ? `${openChecks} open ${openChecks === 1 ? "check" : "checks"}` : !next ? "Task still open" : null,
  ].filter(Boolean).join(" · ");
  return (
    <Link href={{ pathname: `/tasks/${id}`, query: { view: "instructions" } }} scroll={false} prefetch={false}
      className="mt-1 flex min-h-11 w-fit flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md py-1 text-sm text-accent-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
      <span className="inline-flex items-center gap-1 font-medium">
        <ListChecks className="size-4" aria-hidden="true" />
        {label}<span className="sr-only"> for {title}</span>
      </span>
      <span className="vh-tnum text-xs text-ink-2">{detail}</span>
    </Link>
  );
}
