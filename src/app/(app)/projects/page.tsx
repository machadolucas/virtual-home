import type { Metadata } from "next";
import Link from "next/link";
import { ChevronRight, Hammer } from "lucide-react";
import { getDb } from "@/db/client";
import {
  PROJECT_KIND_LABEL,
  PROJECT_STATUS_LABEL,
  PROJECT_STATUS_TONE,
  costVariance,
  formatCents,
} from "@/features/projects/labels";
import { requireSessionPage } from "@/server/auth/session";
import { listProjects } from "@/server/queries/infrastructure/projects";
import { Badge, EmptyState, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";

export const metadata: Metadata = { title: "Projects" };

/**
 * The list of renovations, repairs, installations and inspections.
 *
 * A project is a container for facts that already exist elsewhere — the completions that were
 * recorded, the routes that were drawn, the equipment that was installed. It never invents work
 * (CLAUDE.md rule 6), which is why this list shows link counts rather than a progress bar: the
 * honest measure of a project here is how much of it has actually been written down.
 */
export default async function ProjectsPage() {
  await requireSessionPage("/projects");
  const projects = listProjects(getDb().db);

  return (
    <PageScroll>
      <PageHeader
        eyebrow="House"
        title="Projects"
        description="Track home improvements, repairs and installations."
        actions={
          <Link href="/projects/new" className={buttonClasses({ variant: "primary" })}>
            New project
          </Link>
        }
      />

      {projects.length === 0 ? (
        <EmptyState
          icon={<Hammer />}
          title="No projects yet"
          description="Start with a project name. You can add costs, photos and the equipment involved as the work progresses."
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {projects.map((p) => {
            const variance = costVariance(p.budgetCents, p.actualCostCents);
            const details = [
              p.startedOn && `Started ${p.startedOn}`,
              p.endedOn && `Ended ${p.endedOn}`,
              p.linkCount > 0 && `${p.linkCount} ${p.linkCount === 1 ? "link" : "links"}`,
              p.photoCount > 0 && `${p.photoCount} ${p.photoCount === 1 ? "file" : "files"}`,
            ].filter(Boolean);
            const costs = [
              p.budgetCents !== null && `Budget ${formatCents(p.budgetCents, p.currency ?? "EUR")}`,
              p.actualCostCents !== null && `Actual ${formatCents(p.actualCostCents, p.currency ?? "EUR")}`,
              variance && (variance.deltaCents === 0 ? "On budget" :
                `${formatCents(variance.deltaCents, p.currency ?? "EUR")} ${variance.overspend ? "over" : "under"} budget`),
            ].filter(Boolean);
            return (
              <li key={p.id}>
                <Link href={`/projects/${p.id}`} aria-labelledby={`project-${p.id}`}
                  className="group flex items-center gap-3 rounded-lg border border-line bg-surface px-4 py-3 shadow-panel hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <h2 id={`project-${p.id}`} className="break-words text-base font-semibold text-ink group-hover:underline">{p.name}</h2>
                      <Badge tone={PROJECT_STATUS_TONE[p.status]}>{PROJECT_STATUS_LABEL[p.status]}</Badge>
                    </div>
                    <p className="mt-1 text-xs text-ink-2">{[PROJECT_KIND_LABEL[p.kind], ...details].join(" · ")}</p>
                    {p.summary && <p className="mt-2 text-sm text-ink-2">{p.summary}</p>}
                    {costs.length > 0 && <p className="mt-2 text-sm tabular-nums text-ink-2">{costs.join(" · ")}</p>}
                  </div>
                  <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </PageScroll>
  );
}
