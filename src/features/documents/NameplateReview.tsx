"use client";

import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Nameplate } from "./NameplateContext";
import { Button, Field, Input, Select } from "@/ui";
import { clearEditorDirty, confirmDiscardEdits, markEditorDirty } from "@/features/forms/unsaved";
import { readNameplateEquipment } from "@/server/actions/assets/readNameplateEquipment";
import { saveNameplateIdentifiers } from "@/server/actions/assets/equipment";

const fields = ["modelName", "serialNumber"] as const;
type FieldName = typeof fields[number];
const labels = { modelName: "Model", serialNumber: "Serial number" };
type Identifiers = Record<FieldName, string | null>;
type Unit = Identifiers & { linkId: string; assetId: string; name: string; detail?: string; statusLabel?: string };
type Filing = { id: string; entityId: string };
type Proposal = { values: Partial<Record<FieldName, string>>; unit: Unit | null; needsChoice: boolean };
type Lookup = { key: string; units: Unit[]; error?: string };
function currentIdentifiers(value: unknown): Identifiers | null {
  if (!value || typeof value !== "object" || !("modelName" in value) || !("serialNumber" in value)) return null;
  const { modelName, serialNumber } = value;
  if ((modelName !== null && typeof modelName !== "string") || (serialNumber !== null && typeof serialNumber !== "string")) return null;
  return { modelName, serialNumber };
}
function readError(code: string) {
  return code === "unauthorized" || code === "filing_account_changed"
    ? "Sign back into the account that opened this photo, then try again."
    : "Could not read the equipment details. Your proposal is kept.";
}

/** This form belongs to the retained document. The image renderer and its OCR text can unmount independently. */
export function NameplateReview({ fileId, accountId, filings, children }: {
  fileId: string; accountId: string; filings: Filing[]; children: ReactNode;
}) {
  // The actual form lives beside the recognized text, including in fullscreen. Its
  // dirty marker remains in the retained body when a parked preview releases its renderer.
  const marker = useRef<HTMLSpanElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const focusField = useRef<FieldName | null>(null);
  const activeRequest = useRef(false);
  const [draft, setDraft] = useState<Proposal | null>(null);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [reload, setReload] = useState(0);
  const [conflict, setConflict] = useState<Identifiers | null>(null);
  const [phase, setPhase] = useState<"editing" | "saving" | "uncertain" | "checking">("editing");
  const [message, setMessage] = useState("");
  const [notice, setNotice] = useState("");
  const locked = phase !== "editing";
  const open = draft !== null;
  const key = JSON.stringify([reload, filings.map(filing => [filing.id, filing.entityId])]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    async function read() {
      try {
        const result = await readNameplateEquipment({ fileId, expectedAccountId: accountId });
        if (!active) return;
        if (!result.ok) {
          setLookup({ key, units: [], error: readError(result.error) });
          return;
        }
        setLookup({ key, units: result.data });
        setDraft(previous => {
          if (!previous || previous.needsChoice || previous.unit) return previous;
          return { ...previous, unit: result.data.length === 1 ? result.data[0]! : null, needsChoice: true };
        });
      } catch {
        if (active) setLookup({ key, units: [], error: readError("offline") });
      }
    }
    void read();
    return () => { active = false; };
  }, [open, fileId, accountId, key]);

  useLayoutEffect(() => {
    if (!focusField.current || !form.current?.getClientRects().length) return;
    const input = form.current.elements.namedItem(focusField.current);
    if (input instanceof HTMLInputElement) { input.focus(); focusField.current = null; }
  }, [draft]);
  useEffect(() => {
    if (notice && status.current?.getClientRects().length) status.current.focus();
  }, [notice]);

  function stage(field: FieldName, text: string) {
    if (locked || activeRequest.current || !filings.length) return;
    const before = draft?.values[field];
    if (before !== undefined && before !== text && !window.confirm(`Replace your proposed ${labels[field].toLowerCase()} with this selection?`)) return;
    if (marker.current) markEditorDirty(marker.current);
    focusField.current = field;
    setNotice("");
    setDraft(previous => ({
      unit: previous?.unit ?? null, needsChoice: previous?.needsChoice ?? false,
      values: { ...previous?.values, [field]: text },
    }));
  }
  function finish(text: string) {
    if (marker.current) clearEditorDirty(marker.current);
    if (form.current) clearEditorDirty(form.current);
    setDraft(null); setLookup(null); setConflict(null); setMessage(""); setPhase("editing"); setNotice(text);
  }
  const choices = lookup?.key === key ? lookup : null;
  const unit = draft?.unit;
  const selected = choices?.units.find(row => row.linkId === unit?.linkId && row.assetId === unit?.assetId);
  const pending = phase === "saving" || phase === "checking";
  const staged = fields.filter(field => draft?.values[field] !== undefined);
  const valid = staged.every(field => {
    const text = draft?.values[field]?.trim() ?? "";
    return text.length > 0 && text.length <= 500 && !/[\r\n]/.test(text);
  });
  function optionHint(row: Unit) {
    return [row.detail || row.modelName, row.serialNumber && `Serial ${row.serialNumber}`, row.statusLabel].filter(Boolean).join(" · ");
  }
  const options = choices?.units.map(row => ({ value: row.linkId, label: row.name, hint: optionHint(row), assetId: row.assetId })) ?? [];

  async function save() {
    if (!draft || !unit || !selected || !valid || conflict || locked || activeRequest.current) return;
    activeRequest.current = true;
    setMessage(""); setPhase("saving");
    try {
      const result = await saveNameplateIdentifiers({ fileId, assetId: unit.assetId, linkId: unit.linkId,
        expectedAccountId: accountId, expectedIdentifiers: { modelName: unit.modelName, serialNumber: unit.serialNumber }, ...draft.values });
      if (result.ok) { finish(`Equipment identifiers saved for ${unit.name}.`); return; }
      if (result.error === "internal") { setPhase("uncertain"); return; }
      setPhase("editing");
      if (result.error === "equipment_identifiers_changed") {
        const fresh = currentIdentifiers(result.details);
        if (fresh) { setConflict(fresh); return; }
      }
      if (result.error === "nameplate_link_changed") {
        setReload(value => value + 1);
        setMessage("The nameplate filing changed. Your proposed values are kept.");
      } else if (result.error === "unauthorized" || result.error === "filing_account_changed") setMessage(readError(result.error));
      else setMessage("The identifiers could not be saved. Check the values and try again.");
    } catch { setPhase("uncertain"); }
    finally { activeRequest.current = false; }
  }

  async function checkSaved() {
    if (!unit || !draft || phase !== "uncertain" || activeRequest.current) return;
    activeRequest.current = true;
    setMessage(""); setPhase("checking");
    try {
      const result = await readNameplateEquipment({ fileId, expectedAccountId: accountId, link: { id: unit.linkId, assetId: unit.assetId } });
      if (!result.ok) { setMessage(readError(result.error)); setPhase("uncertain"); return; }
      const current = result.data[0];
      if (!current) {
        setMessage("This photo is no longer filed as this unit’s nameplate. The previous save could not be verified.");
        setPhase("uncertain");
        return;
      }
      if (staged.every(field => current[field] === draft.values[field]?.trim())) {
        finish(`The saved identifiers for ${current.name} match your proposal.`);
      } else {
        setConflict(current); setPhase("editing");
      }
    } catch { setMessage(readError("offline")); setPhase("uncertain"); }
    finally { activeRequest.current = false; }
  }
  function remove(field: FieldName) {
    if (!draft || locked) return;
    const values = { ...draft.values };
    delete values[field];
    setDraft({ ...draft, values });
  }
  const missing = unit && choices && !choices.error && !selected;
  const editor = <>
    <form ref={form} data-unsaved hidden={!draft} aria-label="Review equipment identifiers" className="w-full space-y-3 rounded-lg border border-line p-3"
      onSubmit={event => { event.preventDefault(); void save(); }}>
      {draft && <>
        <h3 className="font-medium">Review equipment identifiers</h3>
        {!choices && <p role="status">Reading current equipment details…</p>}
        {choices?.error && <div role="alert">{choices.error} <Button size="sm" onClick={() => setReload(value => value + 1)}>Retry loading equipment</Button></div>}
        {missing && <p role="alert">{unit.name} no longer has this nameplate filing. Your proposal is kept.</p>}
        {choices && !choices.error && !choices.units.length && !unit && <p role="status">This photo has no current equipment nameplate filing.</p>}
        {choices && (choices.units.length > 1 || (!selected && choices.units.length > 0)) &&
          <Field label="Equipment for these identifiers" required>
            {({ id }) => <Select id={id} value={selected?.linkId ?? ""} placeholder="Choose the equipment on this label" disabled={locked}
              options={options.map(option => options.some(other => other !== option && other.label === option.label && other.hint === option.hint)
                ? { ...option, hint: [option.hint, `Equipment ID ${option.assetId}`].filter(Boolean).join(" · ") } : option)}
              onValueChange={linkId => {
                const next = choices.units.find(row => row.linkId === linkId);
                if (!next) return;
                setDraft({ ...draft, unit: next, needsChoice: true }); setMessage(""); setConflict(null);
              }} />}
          </Field>}
        {unit && <p className="text-sm break-words">Equipment · <Link href={`/equipment/${unit.assetId}`} scroll={false} className="text-accent-text underline">{unit.name}</Link>
          {selected && optionHint(selected) && ` · ${optionHint(selected)}`}</p>}
        {conflict && <p role="alert">The saved identifiers differ from the values you reviewed. Compare them with your proposal before saving.</p>}
        {staged.map(field => <div key={field} className="flex flex-wrap items-end gap-2">
          <Field label={`Proposed ${labels[field].toLowerCase()}`} className="min-w-0 grow basis-48"
            help={unit ? `Saved value · ${(conflict ?? unit)[field] ?? "Not recorded"}` : undefined}
            error={draft.values[field]?.trim() ? undefined : `Enter a ${labels[field].toLowerCase()} or discard the proposal.`}>
            {({ id, describedBy, invalid }) => <Input id={id} name={field} value={draft.values[field] ?? ""} maxLength={500}
              aria-invalid={invalid || undefined} aria-describedby={describedBy} required disabled={locked} onChange={event => setDraft({ ...draft, values: { ...draft.values, [field]: event.target.value } })} />}
          </Field>
          {staged.length > 1 && <Button size="sm" disabled={locked} onClick={() => remove(field)}>Remove proposed {labels[field].toLowerCase()}</Button>}
        </div>)}
        {phase === "uncertain" && <p role="alert">The save response was lost. Check what is on this unit before saving again.</p>}
        {message && <p role="alert">{message}</p>}
        <div className="flex flex-wrap gap-2">
          {phase === "uncertain" || phase === "checking" ? <Button loading={phase === "checking"} onClick={() => void checkSaved()}>Check saved identifiers</Button>
            : conflict && unit ? <Button key="review" onClick={event => {
              // Save becomes available in this position after review. Only a separate activation may submit.
              event.preventDefault();
              setDraft({ ...draft, unit: { ...unit, modelName: conflict.modelName, serialNumber: conflict.serialNumber } });
              setConflict(null);
              setMessage("");
              requestAnimationFrame(() => {
                if (form.current?.getClientRects().length) form.current.querySelector<HTMLButtonElement>("button[type=submit]")?.focus();
              });
            }}>Continue with reviewed values</Button>
            : <Button key="save" type="submit" variant="primary" loading={phase === "saving"} disabled={!selected || !valid}>Save equipment identifiers</Button>}
          <Button disabled={pending} onClick={() => { if (confirmDiscardEdits(marker.current)) finish("Proposal discarded."); }}>Discard proposal</Button>
        </div>
      </>}
    </form>
    {notice && <p ref={status} role="status" tabIndex={-1} className="text-sm">{notice}</p>}
  </>;
  return <Nameplate.Provider value={{ pick: filings.length ? { stage, locked } : undefined, editor }}>
    <span ref={marker} hidden data-unsaved />
    {children}
  </Nameplate.Provider>;
}
