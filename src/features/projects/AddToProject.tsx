"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import type { ProjectLinkEntityKind } from "@/db/schema/infrastructure";
import { addProjectLink } from "@/server/actions/infrastructure/projects";
import { useAction } from "@/features/settings/actionClient";
import { Button, Dialog, Field } from "@/ui";
import { RecordPicker, type RecordCandidate } from "./RecordPicker";
export function AddToProject({ entityKind, entityId, label = "Add to project" }: {
  entityKind: ProjectLinkEntityKind; entityId: string; label?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [project, setProject] = useState<RecordCandidate | null>(null);
  const save = useAction(addProjectLink, {
    successTitle: "Added to project",
    messages: { link_exists: "This record is already linked to that project." },
    onSuccess: () => { setOpen(false); router.refresh(); },
  });
  return <Dialog open={open} onOpenChange={next => {
    if (save.pending) return;
    if (next) { save.reset(); setProject(null); }
    setOpen(next);
  }} title={label}
    trigger={<Button variant="ghost" size="sm">{label}</Button>}
    footer={<Button disabled={!project} loading={save.pending} onClick={() => {
      if (project) save.run({ projectId: project.id, entityKind, entityId, role: null });
    }}>Add link</Button>}>
    <Field label="Project">{({ id }) => <RecordPicker kind="project" id={id} value={project}
      onChange={value => { setProject(value); save.reset(); }} />}</Field>
    {save.error && <p role="alert" className="mt-3 text-sm text-overdue">{save.error}</p>}
  </Dialog>;
}
