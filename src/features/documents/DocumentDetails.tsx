"use client";
import Link from "next/link";
import type { Route } from "next";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Select } from "@/ui";
import { EquipmentFileType } from "@/features/assets/EquipmentFileType";
import { confirmDiscardEdits } from "@/features/forms/unsaved";
import { HouseFiling } from "./HouseFiling";
import { ASSET_DOCUMENT_ROLES, type AssetDocumentRole } from "@/features/assets/labels";
import { useAction } from "@/features/settings/actionClient";
import { attachDocument, setEquipmentFileType, editDocument, retryDocumentText, detachDocument } from "@/server/actions/documents";
import type { EquipmentFileTypeChange } from "@/server/documents/service";
import type { attachment } from "@/db/schema/attachments";
import type { DocumentTargets } from "./LibraryControls";
type LinkTargets = Pick<DocumentTargets, "equipment" | "projects">;

function DocumentLinkForm({ fileId, defaultRole, targets }: { fileId: string; defaultRole: AssetDocumentRole; targets: LinkTargets }) {
  const router = useRouter();
  const [selected, setSelected] = useState("");
  const [chosenRole, setChosenRole] = useState<AssetDocumentRole | null>(null);
  const role = chosenRole ?? defaultRole;
  const options = [
    ...targets.equipment.map(item => ({ value: `asset:${item.id}`, label: item.name, hint: ["Equipment", item.detail].filter(Boolean).join(" · "), kind: "asset" as const, id: item.id })),
    ...targets.projects.map(item => ({ value: `project:${item.id}`, label: item.name, hint: "Project", kind: "project" as const, id: item.id })),
  ];
  const target = options.find(option => option.value === selected);
  const link = useAction(attachDocument, {
    successTitle: "Document linked",
    showErrorToast: false,
    onSuccess: () => { setSelected(""); setChosenRole(null); router.refresh(); },
  });

  return (
    <details className="rounded border border-line p-3">
      <summary className="cursor-pointer font-medium">Link to equipment or project</summary>
      {options.length ? (
        <form data-unsaved className="mt-3 flex flex-wrap items-end gap-3" onSubmit={event => {
          event.preventDefault();
          if (target) link.run({ attachmentId: fileId, entityKind: target.kind, entityId: target.id, role: target.kind === "asset" ? role : "document" });
        }}>
          <Field label="Equipment or project" className="min-w-0 grow basis-56">
            {({ id }) => <Select id={id} value={selected} onValueChange={setSelected} disabled={link.pending}
              placeholder="Choose a record" options={options} />}
          </Field>
          {target?.kind === "asset" && <EquipmentFileType value={role} onChange={setChosenRole} disabled={link.pending} />}
          <Button type="submit" disabled={!target} loading={link.pending}>Link file</Button>
          {link.error && <p role="alert" className="w-full text-overdue">{link.error}</p>}
        </form>
      ) : <p className="mt-2 text-sm text-ink-2">No other equipment or projects to link.</p>}
    </details>
  );
}

type FileMetadata = { caption: string | null; originalFilename: string };
type MetadataKey = keyof FileMetadata;
const metadataKeys = ["caption", "originalFilename"] as const;
const fieldNames = { caption: "title", originalFilename: "filename" } as const;

function readMetadataReview(details: unknown) {
  if (!details || typeof details !== "object" || !("current" in details) || !("conflicts" in details)) return null;
  const { current, conflicts } = details;
  if (!Array.isArray(conflicts) || !current || typeof current !== "object" ||
      !("originalFilename" in current) || typeof current.originalFilename !== "string" ||
      !("caption" in current) || !(current.caption === null || typeof current.caption === "string")) return null;
  const fields = metadataKeys.filter(key => conflicts.includes(key));
  return fields.length ? { fields, current: { caption: current.caption, originalFilename: current.originalFilename } } : null;
}

function DocumentMetadataEditor({ file, onDone }: { file: typeof attachment.$inferSelect; onDone: () => void }) {
  const [expected, setExpected] = useState<FileMetadata>(() => ({ caption: file.caption, originalFilename: file.originalFilename }));
  const [openedAt] = useState(file.updatedAtMs);
  const [draft, setDraft] = useState({ caption: expected.caption ?? "", originalFilename: expected.originalFilename });
  const [review, setReview] = useState<ReturnType<typeof readMetadataReview>>(null);
  const [confirmed, setConfirmed] = useState<MetadataKey[]>([]);
  const save = useAction(async () => {
    const changed = (key: MetadataKey) => confirmed.includes(key) || draft[key].trim() !== (expected[key] ?? "");
    const result = await editDocument({
      id: file.id, expectedUpdatedAtMs: openedAt, expectedMetadata: expected,
      ...(changed("caption") ? { caption: draft.caption.trim() || null } : {}),
      ...(changed("originalFilename") ? { originalFilename: draft.originalFilename.trim() } : {}),
    });
    if (!result.ok && result.error === "document_metadata_changed") setReview(readMetadataReview(result.details));
    return result;
  }, {
    successTitle: "Document updated", showErrorToast: false, onSuccess: onDone,
    messages: { document_metadata_changed: "The document details changed. Review the saved values." },
  });
  function resolve(key: MetadataKey, keepSaved: boolean) {
    if (!review) return;
    const current = review.current[key];
    setExpected(previous => ({ ...previous, [key]: current }));
    if (keepSaved) setDraft(previous => ({ ...previous, [key]: current ?? "" }));
    setConfirmed(previous => previous.includes(key) ? previous : [...previous, key]);
    const remaining = review.fields.filter(field => field !== key);
    setReview(remaining.length ? { ...review, fields: remaining } : null);
    save.reset();
  }

  return <form data-unsaved className="space-y-3" onSubmit={event => {
    event.preventDefault();
    if (!review && !save.pending) save.run(undefined);
  }}>
    <Button disabled={save.pending} onClick={event => {
      const form = event.currentTarget.form;
      if (form && confirmDiscardEdits(form)) onDone();
    }}>Cancel editing</Button>
    <fieldset disabled={save.pending} className="grid gap-3">
      {metadataKeys.map(key => <label key={key}>{key === "caption" ? "Title" : "Filename"}
        <input required={key === "originalFilename"} value={draft[key]} maxLength={key === "caption" ? 500 : 240}
          onChange={event => setDraft({ ...draft, [key]: event.target.value })}
          className="block w-full rounded border border-line bg-surface p-2" />
      </label>)}
      {review && <div role="alert" className="space-y-3 rounded border border-line p-3">
        {review.fields.map(key => <div key={key} className="space-y-2">
          <p>The {fieldNames[key]} changed while you were editing.</p>
          <p className="break-words text-sm">Saved {fieldNames[key]}: {review.current[key] || "No title"}</p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => resolve(key, true)}>Keep saved {fieldNames[key]}</Button>
            <Button onClick={() => resolve(key, false)}>Use my {fieldNames[key]}</Button>
          </div>
        </div>)}
      </div>}
      {save.error && !review && <p role="alert" className="text-overdue">{save.error}</p>}
      <Button type="submit" disabled={Boolean(review)} loading={save.pending}>Save changes</Button>
    </fieldset>
  </form>;
}

export function DocumentDetails({ file, targets, textStatus }: { file: typeof attachment.$inferSelect; targets: LinkTargets; textStatus: string }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const retry = useAction(retryDocumentText, { successTitle: "Text extraction queued", onSuccess: () => router.refresh() });
  return <div className="space-y-3">
    {editing ? <DocumentMetadataEditor file={file} onDone={() => { setEditing(false); router.refresh(); }} />
      : <Button onClick={() => setEditing(true)}>Edit document details</Button>}
    <HouseFiling key={file.id + ":" + file.houseDocumentType} fileId={file.id} type={file.houseDocumentType} />
    <DocumentLinkForm fileId={file.id} defaultRole={file.kind === "manual" ? "manual" : "document"} targets={targets} />
    {file.mime === "application/pdf" && <p className="text-sm text-ink-2">Text index: {({pending:"Waiting for background extraction",ready:"Searchable",scan:"Scanned pages need OCR for text search",encrypted:"Password-protected",failed:"Extraction failed",truncated:"Partially indexed (document limit)"} as Record<string,string>)[textStatus] ?? textStatus}. {textStatus === "failed" && <Button size="sm" loading={retry.pending} onClick={() => retry.run({id:file.id})}>Retry extraction</Button>}</p>}
    {retry.error && <p role="alert" className="text-overdue">{retry.error}</p>}
  </div>;
}

type DocumentRelationship = { id: string; name: string; href: string | null; role: string | null; equipmentId: string | null };

function LinkedEquipmentFileType({ fileId, equipmentId, linkId, name, role, onSaved }: {
  fileId: string; equipmentId: string; linkId: string; name: string; role: AssetDocumentRole | null;
  onSaved: (result: { id: string; role: AssetDocumentRole }) => void;
}) {
  const [submitted, setSubmitted] = useState<EquipmentFileTypeChange | null>(null);
  const change = useAction(setEquipmentFileType, {
    successTitle: "Equipment file type updated",
    showErrorToast: false,
    onSuccess: result => { setSubmitted(null); onSaved(result); },
    messages: {
      equipment_file_type_changed: "This file type changed elsewhere. Reload to see the current type.",
      document_link_not_found: "This link was removed. Reload to see the current links.",
    },
  });
  return (
    <div className="flex flex-col items-start gap-1">
      <EquipmentFileType equipmentName={name} value={role ?? "document"} disabled={change.pending || change.unconfirmed}
        onChange={next => {
          if (next === role) return;
          const request = { attachmentId: fileId, equipmentId, linkId, expectedRole: role, role: next, idempotencyKey: change.idempotencyKey };
          setSubmitted(request);
          change.run(request);
        }} />
      {change.error && <p role="alert" className="max-w-64 text-sm text-overdue">{change.error}</p>}
      {change.unconfirmed && submitted &&
        <Button size="sm" loading={change.pending} onClick={() => change.run(submitted)}>Confirm file type</Button>}
    </div>
  );
}

export function DocumentRelationships({ fileId, links }: { fileId: string; links: DocumentRelationship[] }) {
  const router = useRouter();
  // A parked metadata draft retains the record's old server tree until its edits are saved.
  const [confirmed, setConfirmed] = useState<{ original: DocumentRelationship[]; rows: DocumentRelationship[] } | null>(null);
  const rows = confirmed?.original === links ? confirmed.rows : links;
  function showSavedType(sourceId: string, result: { id: string; role: AssetDocumentRole }) {
    setConfirmed(previous => {
      const current = previous?.original === links ? previous.rows : links;
      return { original: links, rows: sourceId === result.id
        ? current.map(link => link.id === sourceId ? { ...link, role: result.role } : link)
        : current.filter(link => link.id !== sourceId) };
    });
    router.refresh();
  }
  const remove = useAction(detachDocument, { successTitle: "Link removed. Document kept.", onSuccess: () => router.refresh() });
  return (
    <ul className="divide-y divide-line">
      {rows.map(link => {
        const role = ASSET_DOCUMENT_ROLES.find(value => value === link.role);
        const editableEquipment = role || link.role === null ? link.equipmentId : null;
        return (
          <li key={link.id} className="flex flex-wrap items-center gap-2 py-2">
            <span className="min-w-0 flex-1">
              {link.href ? <Link href={link.href as Route} className="text-accent-text underline">{link.name}</Link> : link.name}
              {!editableEquipment && link.role && <span className="ml-2 text-xs text-ink-3">{link.role}</span>}
            </span>
            {editableEquipment && <LinkedEquipmentFileType fileId={fileId} equipmentId={editableEquipment}
              linkId={link.id} name={link.name} role={role ?? null} onSaved={result => showSavedType(link.id, result)} />}
            <Button size="sm" variant="ghost" disabled={remove.pending} onClick={() => {
              if (window.confirm("Remove this link? The document itself will be kept.")) remove.run({ linkId: link.id });
            }}>Unlink</Button>
          </li>
        );
      })}
      {remove.error && <li role="alert" className="text-overdue">{remove.error}</li>}
    </ul>
  );
}
