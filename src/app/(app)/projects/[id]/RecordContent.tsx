import type { Route } from "next";
import type { Metadata } from "next";
import Link from "next/link";
import { getDb } from "@/db/client";
import {
  PROJECT_KIND_LABEL,
  PROJECT_STATUS_LABEL,
  PROJECT_STATUS_TONE,
  projectCostSummary,
  showInHouseHref,
} from "@/features/projects/labels";
import { requireSessionPage } from "@/server/auth/session";
import { readProject } from "@/server/queries/infrastructure/projects";
import { Badge, Panel, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import type { ProjectFormValues } from "../ProjectForm";
import { ProjectDetails } from "./ProjectDetails";

export async function generateMetadata({
  params,
}: PageProps<"/projects/[id]">): Promise<Metadata> {
  const { id } = await params;
  await requireSessionPage(`/projects/${id}`);
  const detail = readProject(getDb().db, id);
  return { title: detail?.project.name ?? "Project" };
}

/**
 * One project: what it was, what it cost, the before and after, what it touched, and what was
 * actually completed as part of it.
 *
 * The timeline is the honest part. It lists **linked completions** and nothing else — no
 * occurrences that merely fall inside the date range, no "probably done" entries (CLAUDE.md rule
 * 6). A voided completion stays on it, marked as voided, because hiding a correction hides the
 * correction.
 */
export default async function ProjectPage({ params }: PageProps<"/projects/[id]">) {
  const { id } = await params;
  await requireSessionPage(`/projects/${id}`);

  const { db } = getDb();
  const detail = readProject(db, id);
  if (!detail) return <p role="status">This record is unavailable. It may have been removed. Close this view to continue.</p>;

  const p = detail.project;
  const costs = projectCostSummary(p);
  const initial: ProjectFormValues & { id: string } = {
    id: p.id,
    currency: p.currency ?? "EUR",
    name: p.name,
    kind: p.kind,
    status: p.status,
    startedOn: p.startedOn ?? "",
    endedOn: p.endedOn ?? "",
    budget: p.budgetCents === null ? "" : (p.budgetCents / 100).toFixed(2),
    actualCost: p.actualCostCents === null ? "" : (p.actualCostCents / 100).toFixed(2),
    summary: p.summary ?? "",
    notes: p.notes ?? "",
  };

  return (
    <PageScroll>
      <PageHeader
        eyebrow={
          <Link href="/projects" className="hover:underline">
            Projects
          </Link>
        }
        title={p.name}
        description={p.summary ?? undefined}
        actions={detail.routeIds.length > 0 && (
          <Link href={showInHouseHref(p.id, detail.routeIds) as Route}
            className={buttonClasses({ variant: "secondary", size: "sm" })}>
            Show in house
          </Link>
        )}
      >
        <div className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
          <Badge tone={PROJECT_STATUS_TONE[p.status]}>{PROJECT_STATUS_LABEL[p.status]}</Badge>
          <span>{PROJECT_KIND_LABEL[p.kind]}</span>
          {p.startedOn ? <span>· started {p.startedOn}</span> : null}
          {p.endedOn ? <span>· ended {p.endedOn}</span> : null}
        </div>
        {costs && <p className="text-sm tabular-nums text-ink-2">{costs}</p>}
      </PageHeader>

      <ProjectDetails initial={initial} links={detail.links} attachments={detail.attachments}>
        {p.notes && (
          <Panel title="Notes">
            <p className="whitespace-pre-wrap text-sm leading-6 text-ink-2">{p.notes}</p>
          </Panel>
        )}
        {detail.timeline.length > 0 && (
          <Panel title="Timeline">
            <ol className="flex flex-col divide-y divide-line">
              {detail.timeline.map((entry) => (
                <li key={entry.completionId} className="flex items-baseline gap-3 py-2">
                  <time dateTime={entry.completedLocalDate} className="w-24 shrink-0 tabular-nums text-xs text-ink-3">
                    {entry.completedLocalDate}
                  </time>
                  <div className="min-w-0">
                    <p className="text-sm">
                      <Link className="text-accent-text hover:underline" href={(detail.links.find((link) => link.entityKind === "completion" && link.entityId === entry.completionId)?.href ?? "/history") as Route}>{entry.title}</Link>
                      {entry.voided ? (
                        <>
                          {" "}
                          <Badge tone="overdue">Voided</Badge>
                        </>
                      ) : entry.outcome !== "done" ? (
                        <>
                          {" "}
                          <Badge tone="neutral">{entry.outcome}</Badge>
                        </>
                      ) : null}
                    </p>
                    {entry.notes ? <p className="text-xs text-ink-2">{entry.notes}</p> : null}
                  </div>
                </li>
              ))}
            </ol>
          </Panel>
        )}
      </ProjectDetails>
    </PageScroll>
  );
}
