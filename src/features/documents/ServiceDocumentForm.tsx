"use client";
import Link from "next/link";
import { useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { z } from "zod";
import { Button, Field, Select, focusRing } from "@/ui";
import { editServiceDocument, removeServiceDocument } from "@/server/actions/documents";
import type { serviceDocumentInput } from "@/server/documents/service";
import { SERVICE_DOCUMENT_KINDS, type ServiceDocumentKind, type serviceDocument } from "@/db/schema/maintenance";
import { useAction } from "@/features/settings/actionClient";
import { AssetUploader } from "@/features/assets/AssetUploader";
import { confirmDiscardEdits, markEditorDirty } from "@/features/forms/unsaved";
import { readPrice } from "@/features/inventory/units";
import type { visitPaperwork } from "@/server/queries/documents";
import type { DocumentTargets } from "./LibraryControls";

export type ServiceTargets = Omit<DocumentTargets, "projects"> & { accountId: string; expectedVisit?: SaveValues["expectedVisit"] };
type RecordData = typeof serviceDocument.$inferSelect;
type SaveValues = z.input<typeof serviceDocumentInput>;
const field = "block min-h-11 w-full rounded border border-line bg-surface px-3";
const relationships = [
  ["assetId", "equipment", "Equipment"], ["bookingId", "bookings", "Booking"], ["completionId", "completions", "Completed work"],
] as const;
function kindLabel(kind: ServiceDocumentKind) { return kind[0]!.toUpperCase() + kind.slice(1); }

interface Props {
  targets: ServiceTargets;
  initial?: RecordData;
  attachmentId?: string;
  defaultEquipmentId?: string;
  onSaved?: (id: string, papers?: ReturnType<typeof visitPaperwork>) => void;
  onCancel?: () => void;
}

export function ServiceDocumentForm({ targets, initial, attachmentId: defaultAttachment, defaultEquipmentId, onSaved, onCancel }: Props) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const pickerId = useId();
  const amountId = useId();
  const [accountId] = useState(targets.accountId);
  const visit = targets.expectedVisit;
  const suggested = visit && targets.providers.find(item => item.id === visit.providerId);
  const [issuer, setIssuer] = useState(initial?.providerId ?? "");
  const initialLinks = visit ? {
    assetId: visit.assetId, bookingId: visit.type === "booking" ? visit.id : null,
    completionId: visit.type === "completion" ? visit.id : null,
  } : { assetId: initial ? initial.assetId : defaultEquipmentId ?? null,
    bookingId: initial?.bookingId ?? null, completionId: initial?.completionId ?? null };
  const [links, setLinks] = useState(initialLinks);
  const [linkError, setLinkError] = useState("");
  const [amountError, setAmountError] = useState("");
  const [attachmentId, setAttachmentId] = useState(initial?.attachmentId ?? defaultAttachment ?? null);
  const [uploading, setUploading] = useState(false);
  const submitted = useRef<SaveValues | null>(null);
  const selected = relationships.flatMap(([key, group, label]) => {
    const id = links[key];
    if (!id) return [];
    const target = targets[group].find(item => item.id === id);
    return [{ key, label, name: target?.name ?? "Unavailable record", detail: visit && key === "assetId" && target?.statusLabel
      ? [target.detail, target.statusLabel].filter(Boolean).join(" · ") : target?.detail }];
  });
  const options = visit ? [] : relationships.flatMap(([key, group, label]) => links[key] ? [] :
    targets[group].map(item => ({ value: `${key}:${item.id}`, label: item.name, hint: [label, item.detail].filter(Boolean).join(" · "), key, id: item.id })));
  const save = useAction(editServiceDocument, {
    successTitle: visit ? "Saved to this visit" : initial ? "Service record saved" : undefined, showErrorToast: false,
    messages: { service_record_request_conflict: "This save already recorded different service details. Reopen the record before editing it.",
      filing_account_changed: "Sign back in to the account that opened this form to save your document.",
      service_visit_changed: "This visit changed or was voided. Check the latest task before filing. Your entries are still here.",
      document_changed: "This service record changed elsewhere. Reload before editing it again.",
      document_relationship_not_found: "A linked record is no longer available. Review the links and provider before saving." },
    onSuccess: result => {
      if (!initial) {
        formRef.current?.reset();
        setLinks(initialLinks);
        setAttachmentId(defaultAttachment ?? null);
      }
      onSaved?.(result.id, "papers" in result ? result.papers : undefined);
      if (visit) return;
      if (initial) router.refresh();
      else router.push(`/documents/${result.id}`);
    },
    onError: () => { if (detailsRef.current) detailsRef.current.open = true; },
  });
  const remove = useAction(removeServiceDocument, { successTitle: "Service record removed. Original file retained.", onSuccess: () => router.push("/documents") });
  const writing = save.pending || remove.pending;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (uploading || writing) return;
    if (save.unconfirmed && submitted.current) {
      save.run({ ...submitted.current, expectedAccountId: accountId, requestId: save.idempotencyKey });
      return;
    }
    if (!selected.length) {
      setLinkError("Choose equipment, a booking or completed work for this record.");
      document.getElementById(pickerId)?.focus();
      return;
    }
    const data = new FormData(event.currentTarget);
    const val = (key: string) => String(data.get(key) ?? "").trim() || null;
    const price = readPrice(val("amount") ?? "");
    if (price.error) {
      setAmountError(price.error);
      if (detailsRef.current) detailsRef.current.open = true;
      document.getElementById(amountId)?.focus();
      return;
    }
    submitted.current = {
      id: initial?.id, expectedUpdatedAtMs: initial?.updatedAtMs, kind: data.get("kind") as ServiceDocumentKind,
      expectedVisit: visit, attachmentId, ...links, providerId: val("providerId"), documentNo: val("documentNo"), notes: val("notes"),
      issuedOn: val("issuedOn"), validUntil: val("validUntil"), amountCents: price.cents, currency: val("currency") ?? undefined,
    };
    save.run({ ...submitted.current, expectedAccountId: accountId, requestId: save.idempotencyKey });
  }

  return (
    <form ref={formRef} data-unsaved className="space-y-4 rounded-lg border border-line p-4" onSubmit={submit}>
      <fieldset disabled={writing || save.unconfirmed} className="grid min-w-0 gap-3 sm:grid-cols-2">
        <legend className="mb-3 text-base font-semibold">{initial ? "Edit service record" : "New service record"}</legend>
        <div className="min-w-0 space-y-2 sm:col-span-2">
          {selected.length > 0 && <ul aria-label="Linked records" className="space-y-1">
            {selected.map(item => <li key={item.key} className="flex items-center justify-between gap-2 rounded-md bg-surface-2 px-2">
              <span className="min-w-0 break-words py-1 text-sm"><span className="text-ink-2">{item.label} · </span>{item.name}
                {item.detail && (!visit || item.key === "assetId") && <span className="block text-xs text-ink-2">{item.detail}</span>}
              </span>
              {!visit && <Button size="sm" variant="ghost" aria-label={`Remove ${item.label.toLowerCase()} link to ${item.name}`}
                onClick={() => { setLinks({ ...links, [item.key]: null }); if (formRef.current) markEditorDirty(formRef.current); }}>Remove</Button>}
            </li>)}
          </ul>}
          {(options.length > 0 || !selected.length) && <Field id={pickerId} label={selected.length ? "Add another related record" : "Equipment, booking or completed work"}
            required={!selected.length} error={linkError || undefined}
            help={!selected.length && !options.length ? "Add equipment or record a booking or completed work first." : undefined}>
            {({ id, describedBy, invalid }) => <Select id={id} value="" options={options} disabled={!options.length || writing || save.unconfirmed}
              invalid={invalid} describedBy={describedBy} placeholder="Choose a record"
              onValueChange={value => {
                const target = options.find(item => item.value === value);
                if (target) { setLinks({ ...links, [target.key]: target.id }); setLinkError(""); }
              }} />}
          </Field>}
        </div>
        <Field label="Record type">{({ id }) =>
          <select id={id} name="kind" defaultValue={initial?.kind ?? (defaultEquipmentId ? "report" : "invoice")} className={field}>
            {SERVICE_DOCUMENT_KINDS.map(kind => <option key={kind} value={kind}>{kindLabel(kind)}</option>)}
          </select>}
        </Field>
        <label>Document number<input name="documentNo" defaultValue={initial?.documentNo ?? ""} maxLength={10000} className={field} /></label>
        <label className="sm:col-span-2">Notes<textarea name="notes" rows={2} defaultValue={initial?.notes ?? ""} maxLength={10000} className={field} /></label>
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
          <AssetUploader accept="application/pdf,image/*" label={attachmentId ? "Replace attached file" : "Attach file"}
            inputLabel="Choose service document file" disabled={writing || save.unconfirmed} onUploadStateChange={setUploading}
            onUploaded={file => {
              if (formRef.current) { setAttachmentId(file.id); markEditorDirty(formRef.current); }
            }} />
          <span role="status" className="text-sm">{uploading ? "Uploading file. You can save when it finishes." : attachmentId ? "File attached" : ""}</span>
        </div>
        {suggested && <div className="flex flex-wrap items-center gap-2 text-sm sm:col-span-2">
          <span className="min-w-0 [overflow-wrap:anywhere]">{visit.type === "booking" ? "Booked with" : "Work by"} {suggested.name}</span>
          <Button type="button" size="sm" variant="secondary" aria-pressed={issuer === suggested.id}
            onClick={() => {
              setIssuer(issuer === suggested.id ? "" : suggested.id);
              if (formRef.current) markEditorDirty(formRef.current);
            }}>{issuer === suggested.id ? "Remove as issuer" : "Use as issuer"}</Button>
        </div>}
        <details ref={detailsRef} open={initial ? true : undefined} onInvalidCapture={event => { event.currentTarget.open = true; }}
          className="rounded-lg border border-line sm:col-span-2">
          <summary className={`cursor-pointer rounded-lg px-3 py-2.5 text-sm font-medium ${focusRing}`}>{visit ? "Provider, dates and amount" : "More details"}</summary>
          <div className="grid gap-3 px-3 pb-3 sm:grid-cols-2">
            <Field label="Provider" className="sm:col-span-2">{({ id }) =>
              <select id={id} name="providerId" value={issuer} onChange={event => setIssuer(event.target.value)} className={field}>
                <option value="">None</option>{targets.providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>}
            </Field>
            <label>Issued on<input type="date" name="issuedOn" defaultValue={initial?.issuedOn ?? ""} className={field} /></label>
            <label>Valid until<input type="date" name="validUntil" defaultValue={initial?.validUntil ?? ""} className={field} /></label>
            <Field label="Amount" id={amountId} error={amountError || undefined}>
              {({ id, describedBy, invalid }) => <input id={id} name="amount" inputMode="decimal" aria-invalid={invalid || undefined} aria-describedby={describedBy}
                defaultValue={initial?.amountCents == null ? "" : (initial.amountCents / 100).toFixed(2)} className={field}
                onChange={() => setAmountError("")} />}
            </Field>
            <label>Currency<input name="currency" required={initial?.currency !== null} pattern="[A-Z]{3}" title="Use a three-letter currency such as EUR."
              maxLength={3} defaultValue={initial ? initial.currency ?? "" : "EUR"} className={field} /></label>
          </div>
        </details>
      </fieldset>
      {(save.error || remove.error) && <p role="alert" className="text-sm text-overdue">{save.error ?? remove.error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={save.pending} disabled={uploading || remove.pending || (!selected.length && !options.length)}>
          {save.unconfirmed ? "Confirm previous save" : "Save service record"}
        </Button>
        {onCancel && <Button type="button" variant="ghost" disabled={writing || uploading || save.unconfirmed} onClick={() => {
          if (!initial || confirmDiscardEdits(formRef.current)) onCancel();
        }}>{initial ? "Cancel editing" : "Cancel service record"}</Button>}
        {initial && <Button variant="danger" loading={remove.pending} disabled={uploading || save.pending || save.unconfirmed} onClick={() => {
          if (window.confirm("Remove this service record? Its original file will be kept.")) remove.run({ id: initial.id });
        }}>Remove record</Button>}
      </div>
    </form>
  );
}

export function ServiceDocumentDetails({ record, targets }: { record: typeof serviceDocument.$inferSelect; targets: ServiceTargets }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return <ServiceDocumentForm initial={record} targets={targets}
      onSaved={() => setEditing(false)} onCancel={() => setEditing(false)} />;
  }
  const provider = targets.providers.find(item => item.id === record.providerId);
  const booking = targets.bookings.find(item => item.id === record.bookingId);
  const completed = targets.completions.find(item => item.id === record.completionId);
  const equipment = targets.equipment.find(item => item.id === (record.assetId ?? completed?.assetId ?? booking?.assetId));
  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm [&>dd]:[overflow-wrap:anywhere] [&>dt]:text-ink-2">
        <dt>Record type</dt><dd>{kindLabel(record.kind)}</dd>
        {record.documentNo && <><dt>Document number</dt><dd>{record.documentNo}</dd></>}
        {equipment && <>
          <dt>Equipment</dt>
          <dd><Link className="text-accent-text underline" href={`/equipment/${equipment.id}`}>{equipment.name}</Link>
            {equipment.detail && <span className="block text-xs text-ink-2">{equipment.detail}</span>}
          </dd>
        </>}
        {booking && <><dt>Booking</dt><dd>{booking.name}</dd></>}
        {completed && <>
          <dt>Completed work</dt>
          <dd><Link className="text-accent-text underline" href={`/history/completions/${completed.id}`}>{completed.name}</Link></dd>
        </>}
        {provider && <>
          <dt>Provider</dt>
          <dd><Link className="text-accent-text underline" href={`/providers/${provider.id}`}>{provider.name}</Link></dd>
        </>}
        {record.issuedOn && <><dt>Issued</dt><dd>{record.issuedOn}</dd></>}
        {record.validUntil && <><dt>Valid until</dt><dd>{record.validUntil}</dd></>}
        {record.amountCents !== null && <><dt>Amount</dt><dd>{(record.amountCents / 100).toFixed(2)} {record.currency}</dd></>}
      </dl>
      {record.notes && <div className="whitespace-pre-wrap text-sm leading-6 [overflow-wrap:anywhere]">{record.notes}</div>}
      <Button onClick={() => setEditing(true)}>Edit service record</Button>
    </div>
  );
}
