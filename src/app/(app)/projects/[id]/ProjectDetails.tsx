"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ProjectAttachmentView, ProjectLinkView } from "@/server/queries/infrastructure/projects";
import { Button } from "@/ui";
import { ProjectForm, type ProjectFormValues } from "../ProjectForm";
import { DeleteProject } from "./DeleteProject";
import { ProjectFiles } from "./ProjectFiles";
import { ProjectLinks } from "./ProjectLinks";

type Mode = "edit" | "links" | "files";

export function ProjectDetails({ initial, links, attachments, children }: {
  initial: ProjectFormValues & { id: string };
  links: readonly ProjectLinkView[];
  attachments: readonly ProjectAttachmentView[];
  children: ReactNode;
}) {
  const [mode, setMode] = useState<Mode | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (mode) {
      root.current?.querySelector<HTMLElement>("[data-project-editor] :is(input, button)")?.focus();
    } else if (opener.current) {
      opener.current.focus();
      opener.current = null;
    }
  }, [mode]);

  const finish = () => setMode(null);

  return (
    <div ref={root} className="flex flex-col gap-5">
      <div hidden={mode !== null}>
        <div className="flex flex-wrap gap-2">
          {([["edit", "Edit project"], ["links", "Link record"], ["files", "Attach file"]] as const)
            .map(([value, label]) => (
              <Button key={value} variant="secondary" onClick={(event) => {
                opener.current = event.currentTarget;
                setMode(value);
              }}>{label}</Button>
            ))}
        </div>
      </div>
      {mode === "edit" && (
        <div data-project-editor className="space-y-4">
          <ProjectForm initial={initial} submitLabel="Save changes" onFinish={finish} />
          <DeleteProject projectId={initial.id} name={initial.name} />
        </div>
      )}
      <ProjectLinks projectId={initial.id} links={links} managing={mode === "links"} onDone={finish} />
      <ProjectFiles projectId={initial.id} attachments={attachments} managing={mode === "files"} onDone={finish} />
      {children}
    </div>
  );
}
