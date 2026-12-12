"use client";

import Link from "next/link";
import { useLayoutEffect, useRef, useState } from "react";
import { EquipmentFileType } from "@/features/assets/EquipmentFileType";
import { ASSET_ATTACHMENT_ROLE_LABEL, ASSET_STATUS_LABEL, type AssetDocumentRole } from "@/features/assets/labels";
import { clearEditorDirty, confirmDiscardEdits } from "@/features/forms/unsaved";
import { searchTerms } from "@/features/search/terms";
import { useAction } from "@/features/settings/actionClient";
import { createEquipmentFromFile } from "@/server/actions/assets/equipment";
import { Button, Field, Input, Select } from "@/ui";

type Candidate = { id: string; name: string; detail?: string; statusLabel?: string };
type Props = {
  fileId: string; accountId: string; defaultRole: AssetDocumentRole;
  candidates: Candidate[]; linkedCandidates: Candidate[];
  onChooseExisting: (id: string, role: AssetDocumentRole) => void;
  onCreated: (unit: { assetId: string; linkId: string; name: string; status: Request["status"]; role: AssetDocumentRole }) => void;
};
type Request = {
  fileId: string; expectedAccountId: string; name: string; status: "installed" | "planned";
  role: AssetDocumentRole; requestId: string;
};

export function NewEquipmentFromFile({ fileId, accountId, defaultRole, candidates, linkedCandidates, onChooseExisting, onCreated }: Props) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [role, setRole] = useState(defaultRole);
  const [status, setStatus] = useState<Request["status"]>("installed");
  const [savedName, setSavedName] = useState("");
  const submitted = useRef<Request | null>(null);
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const returnToTrigger = useRef(false);
  // A deferred focus can steal Enter from the adjacent existing-unit form.
  // Move focus at the commit that opens or cancels this editor.
  useLayoutEffect(() => {
    if (open) form.current?.querySelector("input")?.focus();
    else if (returnToTrigger.current) trigger.current?.focus();
    returnToTrigger.current = false;
  }, [open]);
  const save = useAction(async (input: Request) => {
    try {
      const result = await createEquipmentFromFile(input);
      if (result.ok) return { ok: true as const, data: { ...result.data, name: input.name, status: input.status, role: input.role } };
      if (result.error === "internal") setConfirming(true);
      else if (result.error !== "filing_account_changed" && result.error !== "unauthorized") setConfirming(false);
      return result;
    } catch (error) {
      setConfirming(true);
      throw error;
    }
  }, {
    showErrorToast: false,
    messages: {
      filing_account_changed: "Sign back into the account that opened this document to continue.",
      unsupported_equipment_file: "Choose a PDF or image to file with equipment.",
      document_not_found: "This file is no longer available.",
      equipment_from_file_request_conflict: "This request was already used. Reopen the document to check its equipment.",
    },
    onSuccess: result => {
      setSavedName(result.name);
      setOpen(false);
      setConfirming(false);
      submitted.current = null;
      onCreated(result);
    },
  });
  const locked = save.pending || confirming;
  const typed = searchTerms(name).join(" ");
  const sameName = (unit: Candidate) => searchTerms(unit.name).join(" ") === typed;
  const matches = open && typed ? candidates.filter(sameName) : [];
  const linked = open && typed ? linkedCandidates.filter(sameName) : [];
  const hasMatches = matches.length > 0 || linked.length > 0;
  if (!open) return <div className="mt-2 space-y-1">
    {savedName && <p role="status" className="text-sm text-ink-2">File linked to {savedName}.</p>}
    <Button ref={trigger} size="sm" onClick={() => {
      setName(""); setStatus("installed"); setRole(defaultRole); setSavedName("");
      save.reset(); setOpen(true);
    }}>Add new equipment</Button>
  </div>;

  return <form ref={form} data-unsaved aria-label="New equipment for this file" className="mt-3 space-y-3 rounded-lg bg-surface-2 p-3"
    onSubmit={event => {
      event.preventDefault();
      if (save.pending || !name.trim()) return;
      const input = confirming && submitted.current ? submitted.current : {
        fileId, expectedAccountId: accountId, name: name.trim(), role, status, requestId: save.idempotencyKey,
      };
      submitted.current = input;
      save.run(input);
    }}>
    <fieldset disabled={locked} className="space-y-2">
      <Field label="Equipment name" required>
        {({ id }) => <Input id={id} required maxLength={200} value={name} onChange={event => setName(event.target.value)} />}
      </Field>
      {hasMatches && <div>
        <p className="text-sm font-medium">Equipment with this name</p>
        <ul className="max-h-44 overflow-y-auto">{matches.map(unit => <li key={unit.id}>
          <button type="button" className="min-h-11 text-left text-sm text-accent-text underline" onClick={() => {
            if (form.current) clearEditorDirty(form.current);
            setOpen(false);
            onChooseExisting(unit.id, role);
          }}>
            Use {unit.name}{[unit.detail, unit.statusLabel].filter(Boolean).map(part => ` · ${part}`).join("")}
          </button>
        </li>)}{linked.map(unit => <li key={unit.id} className="text-sm text-ink-2">
          Already linked · <Link href={`/equipment/${unit.id}`} scroll={false} className="text-accent-text underline">
            {unit.name}</Link>{[unit.detail, unit.statusLabel].filter(Boolean).map(part => ` · ${part}`).join("")}
        </li>)}</ul>
      </div>}
      <details>
        <summary className="cursor-pointer py-2 text-sm text-ink-2">
          {ASSET_STATUS_LABEL[status]} · File as {ASSET_ATTACHMENT_ROLE_LABEL[role].toLowerCase()}
        </summary>
        <div className="flex flex-wrap gap-3">
          <Field label="Equipment status">
            {({ id }) => <Select id={id} value={status} disabled={locked} options={[
              { value: "installed", label: ASSET_STATUS_LABEL.installed },
              { value: "planned", label: ASSET_STATUS_LABEL.planned },
            ]} onValueChange={value => { if (value === "planned" || value === "installed") setStatus(value); }} />}
          </Field>
          <EquipmentFileType value={role} onChange={setRole} disabled={locked} label="File type for new equipment" />
        </div>
      </details>
    </fieldset>
    {save.error && <p role="alert" className="text-sm text-overdue">{save.error}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit" variant={hasMatches ? "secondary" : "primary"} loading={save.pending} disabled={!name.trim()}>
        {confirming ? "Confirm equipment and file link" : hasMatches ? "Add a separate unit and link file" : "Add equipment and link file"}
      </Button>
      <Button variant="ghost" disabled={locked} onClick={() => {
        if (form.current && !confirmDiscardEdits(form.current)) return;
        returnToTrigger.current = true;
        setOpen(false);
      }}>Cancel</Button>
    </div>
  </form>;
}
