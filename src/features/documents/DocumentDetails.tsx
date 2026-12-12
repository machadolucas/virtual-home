"use client";
import Link from "next/link";
import type { Route } from "next";
import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Select } from "@/ui";
import { EquipmentFileType } from "@/features/assets/EquipmentFileType";
import { confirmDiscardEdits, markEditorDirty } from "@/features/forms/unsaved";
import { HouseFiling } from "./HouseFiling";
import { ASSET_DOCUMENT_ROLES, ASSET_STATUS_LABEL, type AssetDocumentRole } from "@/features/assets/labels";
import { useAction } from "@/features/settings/actionClient";
import { attachDocument, fileEquipmentDocument, setEquipmentFileType, editDocument, retryDocumentText, detachDocument } from "@/server/actions/documents";
import type { documentLinkTargets, EquipmentFileTypeChange } from "@/server/documents/service";
import type { attachment } from "@/db/schema/attachments";
import { NewEquipmentFromFile } from "./NewEquipmentFromFile";
import { NameplateReview } from "./NameplateReview";
import type { ManualFileHint, ManualMatchGroup } from "@/server/documents/manualSharing";
import { ManualSharing } from "./ManualSharing";

type LinkTargets = ReturnType<typeof documentLinkTargets>;
type DocumentRelationship = {
  id: string; entityKind: string; entityId: string; name: string; detail?: string; statusLabel?: string;
  href: string | null; role: string | null;
};

function DocumentLinkForm({ accountId, fileId, defaultRole, targets, linkedCandidates, initialOpen, equipmentFile, modelHints, onFiled }: {
  accountId: string; fileId: string; defaultRole: AssetDocumentRole; targets: LinkTargets; initialOpen: boolean;
  linkedCandidates: LinkTargets["equipment"];
  equipmentFile: boolean;
  modelHints: ManualFileHint[];
  onFiled: (row: DocumentRelationship) => void;
}) {
  const [openedOnArrival] = useState(initialOpen);
  const filing = useRef<HTMLDetailsElement>(null);
  const newEquipment = useRef<HTMLFieldSetElement>(null);
  const [confirmedFilings, setConfirmedFilings] = useState(0);
  const lastHandled = useRef(0);
  const revealUnlinkedManual = useCallback((element: HTMLDetailsElement | null) => {
    filing.current = element;
    if (element && initialOpen) element.open = true;
  }, [initialOpen]);
  const [selected, setSelected] = useState("");
  const [chosenRole, setChosenRole] = useState<AssetDocumentRole | null>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const focusChoice = useRef(false);
  useLayoutEffect(() => {
    if (!focusChoice.current) return;
    focusChoice.current = false;
    submitButton.current?.focus();
  }, [selected]);
  const role = chosenRole ?? defaultRole;
  const options = [
    ...targets.equipment.map(item => {
      const context = [item.detail, item.statusLabel].filter(Boolean).join(" · ");
      return { ...item, value: `asset:${item.id}`, label: item.name, context, hint: `Equipment · ${context}`, kind: "asset" as const };
    }),
    ...targets.projects.map(item => ({ ...item, value: `project:${item.id}`, label: item.name, detail: "", statusLabel: "", context: "", hint: "Project", kind: "project" as const })),
  ];
  const target = options.find(option => option.value === selected);
  type Choice = { target: typeof options[number]; role: AssetDocumentRole; modelReview?: string };
  const [submitted, setSubmitted] = useState<Choice | null>(null);
  const [confirming, setConfirming] = useState(false);
  function filed(row: DocumentRelationship) {
    setConfirmedFilings(n => n + 1);
    onFiled(row);
  }
  useLayoutEffect(() => {
    if (confirmedFilings === lastHandled.current) return;
    lastHandled.current = confirmedFilings;
    // The existing-unit picker and new-equipment form can each have an independent draft.
    const details = filing.current;
    if (!details?.open || selected || submitted || newEquipment.current?.querySelector("form")) return;
    const active = details.ownerDocument.activeElement;
    if (details.getClientRects().length && !details.closest("[inert]") && (details.contains(active) || active === details.ownerDocument.body)) {
      details.querySelector("summary")?.focus({ preventScroll: true });
    }
    details.open = false;
  }, [confirmedFilings, selected, submitted]);
  const link = useAction(async (choice: Choice) => {
    const { target: item, role: fileRole } = choice;
    const result = item.kind === "asset" && equipmentFile
      ? await fileEquipmentDocument({ assetId: item.id, attachmentId: fileId, role: fileRole, expectedAccountId: accountId,
          modelReview: choice.modelReview })
      : await attachDocument({ attachmentId: fileId, entityKind: item.kind, entityId: item.id, role: fileRole });
    if (!result.ok) {
      if (!["internal", "filing_account_changed", "unauthorized"].includes(result.error)) setConfirming(false);
      return result;
    }
    return { ok: true as const, data: { id: result.data.id, entityKind: item.kind, entityId: item.id, name: item.label,
      detail: item.detail, statusLabel: item.statusLabel, href: `/${item.kind === "asset" ? "equipment" : "projects"}/${item.id}`, role: fileRole } };
  }, {
    successTitle: "Document linked", showErrorToast: false,
    messages: {
      filing_account_changed: "Sign back into the account that selected this equipment.",
      file_already_on_equipment: "Already filed on this equipment. Reload the document to see its saved file type.",
      manual_hint_changed: "The manual or equipment changed. Reopen this file to check the model before linking.",
    },
    onSuccess: row => { setSelected(""); setChosenRole(null); setSubmitted(null); setConfirming(false); filed(row); },
  });
  const unconfirmed = link.unconfirmed || confirming;
  function submit(choice: Choice | null) {
    if (!choice || link.pending) return;
    setConfirming(unconfirmed);
    setSubmitted(choice);
    link.run(choice);
  }
  const hints = initialOpen && equipmentFile && !selected && !unconfirmed && role === "manual" ? modelHints : [];
  const equipment = new Map(options.filter(option => option.kind === "asset").map(item => [item.id, item]));
  const displayedTarget = unconfirmed && submitted ? submitted.target : target;
  const shownOptions = displayedTarget && !options.some(item => item.value === displayedTarget.value) ? [...options, displayedTarget] : options;
  return (
    <details open={openedOnArrival || undefined} ref={revealUnlinkedManual} className="rounded border border-line p-3">
      <summary className="cursor-pointer font-medium">Link to equipment or project</summary>
      {options.length || submitted ? (
        <form data-unsaved className="mt-3 flex flex-wrap items-end gap-3" onSubmit={event => {
          event.preventDefault();
          const choice = unconfirmed ? submitted : target ? { target, role: target.kind === "project" ? "document" as const : role } : null;
          submit(choice);
        }}>
          {hints.length > 0 && <section aria-label="Possible equipment for this manual"
            className="w-full min-w-0 rounded-lg bg-accent-soft p-3 text-sm [overflow-wrap:anywhere]">
            <h3 className="font-medium">Is this the right equipment?</h3>
            <ul className="mt-1 max-h-52 divide-y divide-line overflow-y-auto">
              {hints.map(hint => {
                const item = equipment.get(hint.id);
                return item && <li key={hint.id} className="flex flex-wrap items-center gap-2 py-2">
                  <div className="min-w-0 flex-1 basis-44">
                    <p className="font-medium">{item.label}</p>
                    <p className="text-xs text-ink-2">{item.detail}</p>
                    <p className="text-xs text-ink-2">{hint.code} in the {hint.source === "filename" ? "file name" : "title"}</p>
                  </div>
                  <Button type="button" variant="secondary" size="sm" disabled={link.pending}
                    aria-label={`File manual with ${item.label} · ${item.detail}`}
                    onClick={() => submit({ target: item, role: "manual", modelReview: hint.review })}>File manual</Button>
                </li>;
              })}
            </ul>
          </section>}
          <Field label="Equipment or project" className="min-w-0 grow basis-56" help={displayedTarget?.context}>
            {({ id, describedBy }) => <Select id={id} describedBy={describedBy} value={displayedTarget?.value ?? ""} onValueChange={setSelected} disabled={link.pending || unconfirmed}
              placeholder="Search by name, room or model" options={shownOptions} />}
          </Field>
          {displayedTarget?.kind === "asset" && <EquipmentFileType value={unconfirmed && submitted ? submitted.role : role} onChange={setChosenRole} disabled={link.pending || unconfirmed} />}
          <Button ref={submitButton} type="submit" disabled={unconfirmed ? !submitted : !target} loading={link.pending}>{unconfirmed ? "Confirm file link" : "Link file"}</Button>
          {link.error && <p role="alert" className="w-full text-sm text-overdue">{link.error}</p>}
        </form>
      ) : <p className="mt-2 text-sm text-ink-2">No other equipment or projects to link.</p>}
      {equipmentFile && <fieldset ref={newEquipment} className="mt-3" disabled={link.pending || unconfirmed}>
        <NewEquipmentFromFile key={`${accountId}:${fileId}`} fileId={fileId} accountId={accountId} defaultRole={defaultRole}
          onCreated={({ linkId, assetId, name, status, role }) => filed({
            id: linkId, entityKind: "asset", entityId: assetId, name, statusLabel: ASSET_STATUS_LABEL[status], role, href: `/equipment/${assetId}`,
          })}
          candidates={targets.equipment} linkedCandidates={linkedCandidates} onChooseExisting={(id, selectedRole) => {
            if (link.pending || unconfirmed) return;
            setSelected(`asset:${id}`);
            setChosenRole(selectedRole);
            if (submitButton.current?.form) markEditorDirty(submitButton.current.form);
            if (selected === `asset:${id}`) submitButton.current?.focus();
            else focusChoice.current = true;
          }} />
      </fieldset>}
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

function DocumentDetails({ file, textStatus, accountId }: { file: typeof attachment.$inferSelect; textStatus: string; accountId: string }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const retry = useAction(retryDocumentText, { successTitle: "Text extraction queued", onSuccess: () => router.refresh() });
  return <div className="space-y-3">
    {editing ? <DocumentMetadataEditor file={file} onDone={() => { setEditing(false); router.refresh(); }} />
      : <Button onClick={() => setEditing(true)}>Edit document details</Button>}
    <HouseFiling key={file.id} fileId={file.id} type={file.houseDocumentType} updatedAtMs={file.updatedAtMs} accountId={accountId} />
    {file.mime === "application/pdf" && <p className="text-sm text-ink-2">Text index: {({pending:"Waiting for background extraction",ready:"Searchable",scan:"Scanned pages need OCR for text search",encrypted:"Password-protected",failed:"Extraction failed",truncated:"Partially indexed (document limit)"} as Record<string,string>)[textStatus] ?? textStatus}. {textStatus === "failed" && <Button size="sm" loading={retry.pending} onClick={() => retry.run({id:file.id})}>Retry extraction</Button>}</p>}
    {retry.error && <p role="alert" className="text-overdue">{retry.error}</p>}
  </div>;
}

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

export function DocumentFileBody({ file, accountId, targets, links, sameModel, modelHints, textStatus, serviceRecord, children }: {
  file: typeof attachment.$inferSelect; accountId: string; targets: LinkTargets; links: DocumentRelationship[];
  sameModel: ManualMatchGroup[]; textStatus: string; serviceRecord: boolean; children: ReactNode;
  modelHints: ManualFileHint[];
}) {
  const router = useRouter();
  // A parked title draft retains its server tree. Confirmed actions update the latest rows
  // in that tree, including additions from earlier actions. A fresh server tree takes over.
  const [relationships, setRelationships] = useState({ serverRows: links, rows: links });
  if (relationships.serverRows !== links) setRelationships({ serverRows: links, rows: links });
  const [createdUnits, setCreatedUnits] = useState<LinkTargets["equipment"]>([]);
  const equipment = new Map(targets.equipment.map(unit => [unit.id, unit]));
  // The reader's quick creation only asks for a name. A newly created unit
  // cannot have model matches until equipment details have been added.
  const possibleSources = relationships.rows.filter(row => row.entityKind === "asset" && equipment.has(row.entityId));
  for (const unit of createdUnits) if (!equipment.has(unit.id)) equipment.set(unit.id, unit);
  const rows = relationships.rows;
  function changeLinks(change: (current: DocumentRelationship[]) => DocumentRelationship[]) {
    setRelationships(current => ({ ...current, rows: change(current.rows) }));
    router.refresh();
  }
  const manual = file.kind === "manual" || rows.some(row => row.entityKind === "asset" && row.role === "manual");
  const early = manual && !serviceRecord;
  const filed = new Set(rows.filter(row => row.entityKind !== "asset" || row.role !== "close_up").map(row => `${row.entityKind}:${row.entityId}`));
  const available = { equipment: [...equipment.values()].filter(item => !filed.has(`asset:${item.id}`)),
    projects: targets.projects.filter(item => !filed.has(`project:${item.id}`)) };
  const linkedCandidates = [...equipment.values()].filter(item => filed.has(`asset:${item.id}`));
  function showFiled(row: DocumentRelationship) {
    if (row.entityKind === "asset" && !equipment.has(row.entityId)) {
      const unit = { id: row.entityId, name: row.name, detail: row.detail ?? "", statusLabel: row.statusLabel ?? "" };
      setCreatedUnits(previous => previous.some(item => item.id === unit.id) ? previous : [...previous, unit]);
    }
    changeLinks(current => current.some(link => link.id === row.id) ? current : [...current, row]);
  }
  const filing = <div key="filing" className="space-y-3">
    {!serviceRecord && (file.mime === "application/pdf" || file.mime.startsWith("image/")) &&
      <ManualSharing accountId={accountId} fileId={file.id} filings={possibleSources}
        initialGroups={rows === links ? sameModel : undefined}
        onFiled={({ ids, links: updated }) => changeLinks(current => [
          ...current.filter(row => row.entityKind !== "asset" || !ids.includes(row.entityId)), ...updated,
        ])} />}
    {rows.length > 0 && <section aria-label="Linked records"><h2 className="font-medium">Linked records</h2>
      <DocumentRelationships fileId={file.id} rows={rows} onChange={changeLinks} /></section>}
    <DocumentLinkForm accountId={accountId} fileId={file.id} defaultRole={manual ? "manual" : "document"}
      targets={available} modelHints={modelHints} linkedCandidates={linkedCandidates} initialOpen={early && linkedCandidates.length === 0}
      equipmentFile={file.mime === "application/pdf" || file.mime.startsWith("image/")}
      onFiled={showFiled} />
  </div>;
  const preview = <div key="preview" className="space-y-4">
    {file.mime.startsWith("image/") ? <NameplateReview fileId={file.id} accountId={accountId}
      filings={rows.filter(row => row.entityKind === "asset" && row.role === "nameplate")}>{children}</NameplateReview> : children}
  </div>;
  const details = <DocumentDetails key="details" file={file} textStatus={textStatus} accountId={accountId} />;
  return <div className="space-y-4">{early ? [filing, preview, details] : [preview, details, filing]}</div>;
}

function DocumentRelationships({ fileId, rows, onChange }: { fileId: string; rows: DocumentRelationship[];
  onChange: (change: (current: DocumentRelationship[]) => DocumentRelationship[]) => void }) {
  const listId = useId();
  function showSavedType(sourceId: string, result: { id: string; role: AssetDocumentRole }) {
    onChange(current => {
      if (sourceId !== result.id && current.some(link => link.id === result.id)) {
        return current.filter(link => link.id !== sourceId);
      }
      return current.map(link => link.id === sourceId ? { ...link, id: result.id, role: result.role } : link);
    });
  }
  const remove = useAction(async (input: { linkId: string }) => {
    const result = await detachDocument(input);
    if (!result.ok && result.error === "photo_used_by_check") {
      const details = result.details as { message?: string } | undefined;
      if (details?.message) return { ...result, error: details.message };
    }
    return result;
  }, { successTitle: "Link removed. Document kept.",
    onSuccess: result => onChange(current => current.filter(link => link.id !== result.id)) });
  return (
    <ul className={rows.length > 4 ? "max-h-80 divide-y divide-line overflow-y-auto px-1" : "divide-y divide-line"}>
      {rows.map(link => {
        const role = ASSET_DOCUMENT_ROLES.find(value => value === link.role);
        const editableEquipment = link.entityKind === "asset" && (role || link.role === null) ? link.entityId : null;
        const detailId = link.detail || link.statusLabel ? `${listId}-${encodeURIComponent(link.id)}` : undefined;
        return (
          <li key={link.id} className="flex flex-wrap items-center gap-2 py-2">
            <span className="min-w-0 grow basis-48 [overflow-wrap:anywhere]">
              {link.href ? <Link href={link.href as Route} aria-describedby={detailId} className="inline-flex min-h-11 items-center text-accent-text underline md:min-h-8">{link.name}</Link> : link.name}
              {detailId && <span id={detailId} className="block text-xs text-ink-2">{[link.detail, link.statusLabel].filter(Boolean).join(" · ")}</span>}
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
