"use client";
import type { Route } from "next";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import type { ProjectLinkEntityKind } from "@/db/schema/infrastructure";
import { PROJECT_LINK_KINDS } from "@/features/projects/wire";
import { PROJECT_LINK_LABEL } from "@/features/projects/labels";
import { clearEditorDirty, confirmDiscardEdits, markEditorDirty } from "@/features/forms/unsaved";
import { useAction } from "@/features/settings/actionClient";
import { RecordPicker, type RecordCandidate } from "@/features/projects/RecordPicker";
import type { ProjectLinkView } from "@/server/queries/infrastructure/projects";
import { addProjectLink, removeProjectLink } from "@/server/actions/infrastructure/projects";
import { Badge, Button, Field, Input, Panel, Select } from "@/ui";

/**
 * What this project touched.
 *
 * Existence is validated on the server before the row is written, because `project_link` is
 * polymorphic and SQLite cannot declare the foreign key. A link whose target has since disappeared
 * shows as **missing** with its raw id, rather than as a plausible-looking name — a dangling link
 * the UI hides is a dangling link nobody ever fixes.
 *
 * Every kind uses a paginated record search so linking never requires a database id.
 */
export function ProjectLinks({
  projectId,
  links,
  managing,
  onDone,
}: {
  projectId: string;
  links: readonly ProjectLinkView[];
  managing: boolean;
  onDone: () => void;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [kind, setKind] = useState<ProjectLinkEntityKind>("asset");
  const [record, setRecord] = useState<RecordCandidate | null>(null);
  const [role, setRole] = useState("");
  const linkedIds = links.filter(link => link.entityKind === kind).map(link => link.entityId);
  const alreadyLinked = record !== null && linkedIds.includes(record.id);

  const add = useAction(addProjectLink, {
    successTitle: "Linked",
    messages: {
      link_exists: "That is already linked to this project.",
      not_found: "Nothing with that id exists, so the link was not created.",
    },
    onSuccess: () => {
      if (formRef.current) clearEditorDirty(formRef.current);
      setRecord(null);
      setRole("");
      router.refresh();
    },
  });
  const remove = useAction(removeProjectLink, {
    successTitle: "Unlinked",
    onSuccess: () => router.refresh(),
  });

  if (!managing && links.length === 0) return null;

  // Search text is a filter. Only the kind, selected record and role make a link draft.
  const markDraft = () => { if (formRef.current) markEditorDirty(formRef.current); };
  const finish = () => {
    if (!confirmDiscardEdits(formRef.current)) return;
    add.reset();
    setKind("asset");
    setRecord(null);
    setRole("");
    onDone();
  };

  return (
    <Panel
      title="Linked records"
      footer={
        add.error ? (
          <span role="alert" className="text-overdue">
            {add.error}
          </span>
        ) : null
      }
    >
      {links.length > 0 && (
        <ul className="flex flex-col divide-y divide-line">
          {links.map((link) => (
            <li key={link.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="text-sm [overflow-wrap:anywhere]">
                  {link.label === null ? (
                    <span className="text-ink-2">
                      <Badge tone="overdue">Missing</Badge>{" "}
                      <code className="text-xs">{link.entityId}</code>
                    </span>
                  ) : link.href ? (
                    <Link href={(link.href) as Route} prefetch={link.entityKind === "infra_route" ? false : null}
                      className="text-accent-text hover:underline">
                      {link.label}
                    </Link>
                  ) : (
                    link.label
                  )}
                </p>
                <p className="text-xs text-ink-3 [overflow-wrap:anywhere]">
                  {PROJECT_LINK_LABEL[link.entityKind]}
                  {link.hint && ` · ${link.hint}`}
                  {link.entityKind === "infra_route" && link.label !== null &&
                    ` · ${link.routeHint ?? "Unavailable on this map"}`}
                  {link.role ? ` · ${link.role}` : ""}
                </p>
              </div>
              {managing && <Button
                size="sm"
                variant="ghost"
                loading={remove.pending}
                onClick={() => remove.run({ linkId: link.id })}
              >
                Unlink
              </Button>}
            </li>
          ))}
        </ul>
      )}

      {managing && <form ref={formRef} data-project-editor
        className={links.length ? "mt-4 border-t border-line pt-4" : undefined}
        onSubmit={(event) => {
          event.preventDefault();
          if (!record || add.pending || alreadyLinked) return;
          add.run({
            projectId,
            entityKind: kind,
            entityId: record.id,
            role: role.trim() === "" ? null : role.trim(),
          });
        }}
      >
        <fieldset disabled={add.pending} className="flex min-w-0 flex-col gap-3">
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <Field label="What kind">
              {({ id }) => (
                <Select
                  id={id}
                  value={kind}
                  onValueChange={(v) => {
                    if (v === kind) return;
                    markDraft();
                    setKind(v as ProjectLinkEntityKind);
                    setRecord(null);
                  }}
                  options={PROJECT_LINK_KINDS.map((k) => ({
                    value: k,
                    label: PROJECT_LINK_LABEL[k],
                  }))}
                />
              )}
            </Field>
            <Field label="Role (optional)">
              {({ id }) => (
                <Input
                  id={id}
                  value={role}
                  placeholder="Replaced, inspected, paid for…"
                  onChange={(e) => { markDraft(); setRole(e.target.value); }}
                  maxLength={60}
                />
              )}
            </Field>
            <Field label="Which record" className="min-w-0 sm:col-span-2">{({ id }) =>
              <RecordPicker id={id} kind={kind} value={record} linkedIds={linkedIds}
                onChange={(value) => { markDraft(); setRecord(value); add.reset(); }} />}</Field>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              className="self-start"
              loading={add.pending}
              disabled={!record || alreadyLinked}
            >
              Add link
            </Button>
            <Button variant="ghost" size="sm" onClick={finish}>Done linking</Button>
          </div>
        </fieldset>
      </form>}
    </Panel>
  );
}
