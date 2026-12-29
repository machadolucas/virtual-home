import Link from "next/link";
import type { RepeatWork } from "@/server/queries/maintenance/repeatWork";

/** Only rendered for a single receipt, never per row of the history list. */
export function RepeatWorkLink({ prior }: { prior: RepeatWork | null }) {
  if (!prior) return null;
  return (
    <Link href={prior.openTaskId ? `/tasks/${encodeURIComponent(prior.openTaskId)}`
        : `/tasks/new?repeat=${encodeURIComponent(prior.completionId)}`}
      scroll={false} prefetch={false}
      className="inline-flex min-h-11 items-center text-sm font-medium text-accent-text underline underline-offset-4">
      {prior.openTaskId ? "Open matching task" : "Do again"}
    </Link>
  );
}
