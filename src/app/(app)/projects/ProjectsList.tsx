"use client";

import Link from "next/link";
import { ChevronRight, Search } from "lucide-react";
import { useId, useRef, useState, useSyncExternalStore } from "react";
import type { ProjectKind, ProjectStatus } from "@/db/schema/infrastructure";
import { PROJECT_KIND_LABEL, PROJECT_STATUS_LABEL, PROJECT_STATUS_TONE } from "@/features/projects/labels";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { Badge, Button, EmptyState, Input } from "@/ui";

const SEARCH_THRESHOLD = 6;
const QUERY_CHANGED = "vh-project-query-changed";
const PROJECT_GROUPS: readonly { id: string; label: string; statuses: readonly ProjectStatus[] }[] = [
  { id: "current", label: "In progress and planned", statuses: ["in_progress", "planned"] },
  { id: "ideas", label: "Ideas", statuses: ["idea"] },
  { id: "closed", label: "Closed projects", statuses: ["done", "abandoned"] },
];

export interface ProjectListItem {
  id: string;
  name: string;
  kind: ProjectKind;
  status: ProjectStatus;
  startedOn: string | null;
  endedOn: string | null;
  linkCount: number;
  photoCount: number;
  summary: string | null;
  costs: string;
}

function readQuery(): string | null {
  const url = new URL(window.location.href);
  if (url.pathname !== "/projects") return null;
  return (url.searchParams.get("q") ?? "").slice(0, 200);
}

function subscribeQuery(onChange: () => void): () => void {
  window.addEventListener("popstate", onChange);
  window.addEventListener(QUERY_CHANGED, onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(QUERY_CHANGED, onChange);
  };
}

function replaceQuery(query: string) {
  const url = new URL(window.location.href);
  if (url.pathname !== "/projects" || (url.searchParams.get("q") ?? "") === query) return;
  if (query === "") url.searchParams.delete("q");
  else url.searchParams.set("q", query);

  // Next copies its own router state. Carry forward the app's record and draft markers.
  const { vhRecord, vhEditorGuard } = window.history.state ?? {};
  window.history.replaceState({ vhRecord, vhEditorGuard }, "", url);
  window.dispatchEvent(new Event(QUERY_CHANGED));
}

export function ProjectsList({ projects, initialQuery }: {
  projects: ProjectListItem[];
  initialQuery: string;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const urlQuery = useSyncExternalStore(subscribeQuery, readQuery, () => initialQuery);
  const [lastQuery, setLastQuery] = useState(initialQuery);
  // An intercepted record keeps this list mounted on the record URL.
  if (urlQuery !== null && lastQuery !== urlQuery) setLastQuery(urlQuery);
  const query = urlQuery ?? lastQuery;
  const terms = searchTerms(query);
  const matches = projects.filter(project => matchesSearchTerms(terms, [project.name]));
  const showSearch = projects.length >= SEARCH_THRESHOLD || query.length > 0;
  const groups = PROJECT_GROUPS.map(group => ({
    ...group,
    rows: group.statuses.flatMap(status => matches.filter(project => project.status === status)),
  }));

  return (
    <>
      {showSearch && (
        <div role="search" aria-label="Projects" className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 grow basis-40 sm:max-w-sm">
            <Input
              ref={searchRef}
              type="search"
              enterKeyHint="done"
              aria-label="Find a project by name"
              aria-controls={listId}
              placeholder="Find a project by name"
              icon={<Search aria-hidden="true" />}
              value={query}
              onChange={event => replaceQuery(event.target.value)}
              maxLength={200}
              className="[&::-webkit-search-cancel-button]:hidden"
            />
          </div>
          {query && (
            <Button variant="ghost" onClick={() => {
              searchRef.current?.focus();
              replaceQuery("");
            }}>
              Clear search
            </Button>
          )}
          <p role="status" className="sr-only">
            {matches.length} {terms.length > 0 ? "matching " : ""}{matches.length === 1 ? "project" : "projects"}
          </p>
        </div>
      )}
      <div id={listId} className="space-y-5">
        {matches.length === 0 ? (
          <EmptyState title="No matching projects" description="Try a shorter name or clear the search to see every project." />
        ) : groups.filter(group => group.rows.length > 0).map(group => (
          <section key={group.id} aria-labelledby={`projects-${group.id}`} className="space-y-2">
            <h2 id={`projects-${group.id}`} className="text-sm font-semibold text-ink">
              {group.label}
            </h2>
            <ul className="flex flex-col gap-2">
              {group.rows.map(project => <ProjectListRow key={project.id} project={project} />)}
            </ul>
          </section>
        ))}
      </div>
    </>
  );
}

function ProjectListRow({ project }: { project: ProjectListItem }) {
  const details = [
    PROJECT_KIND_LABEL[project.kind],
    project.startedOn && `Started ${project.startedOn}`,
    project.endedOn && `Ended ${project.endedOn}`,
    project.linkCount > 0 && `${project.linkCount} ${project.linkCount === 1 ? "link" : "links"}`,
    project.photoCount > 0 && `${project.photoCount} ${project.photoCount === 1 ? "file" : "files"}`,
  ].filter(Boolean);

  return (
    <li>
      <Link
        href={`/projects/${project.id}`}
        aria-labelledby={`project-${project.id}`}
        aria-describedby={`project-status-${project.id}`}
        className="group flex items-center gap-3 rounded-lg border border-line bg-surface px-3 py-2.5 shadow-panel hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:px-4"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h3 id={`project-${project.id}`} className="min-w-0 font-semibold text-ink [overflow-wrap:anywhere] group-hover:underline">
              {project.name}
            </h3>
            <span id={`project-status-${project.id}`}>
              <Badge tone={PROJECT_STATUS_TONE[project.status]}>{PROJECT_STATUS_LABEL[project.status]}</Badge>
            </span>
          </div>
          <p className="mt-1 text-xs text-ink-2">{details.join(" · ")}</p>
          {project.summary && <p className="mt-1 line-clamp-2 text-sm text-ink-2 [overflow-wrap:anywhere]">{project.summary}</p>}
          {project.costs && <p className="mt-1 text-xs tabular-nums text-ink-2">{project.costs}</p>}
        </div>
        <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
      </Link>
    </li>
  );
}
