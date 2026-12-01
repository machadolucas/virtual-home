import type { Metadata } from "next";
import Link from "next/link";
import { Hammer } from "lucide-react";
import { getDb } from "@/db/client";
import { projectCostSummary } from "@/features/projects/labels";
import { requireSessionPage } from "@/server/auth/session";
import { listProjects } from "@/server/queries/infrastructure/projects";
import { EmptyState, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { ProjectsList, type ProjectListItem } from "./ProjectsList";

export const metadata: Metadata = { title: "Projects" };

export default async function ProjectsPage({ searchParams }: {
  searchParams?: Promise<{ q?: string | string[] }>;
} = {}) {
  await requireSessionPage("/projects");
  const rawQuery = (await searchParams)?.q;
  const query = ((Array.isArray(rawQuery) ? rawQuery[0] : rawQuery) ?? "").slice(0, 200);
  const projects: ProjectListItem[] = listProjects(getDb().db).map(project => ({
    id: project.id,
    name: project.name,
    kind: project.kind,
    status: project.status,
    startedOn: project.startedOn,
    endedOn: project.endedOn,
    linkCount: project.linkCount,
    photoCount: project.photoCount,
    summary: project.summary,
    costs: projectCostSummary(project),
  }));

  return (
    <PageScroll>
      <PageHeader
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
      ) : <ProjectsList projects={projects} initialQuery={query} />}
    </PageScroll>
  );
}
