"use client";
import Link from "next/link";
import { useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import type { z } from "zod";
import { Button, Field, Select, focusRing } from "@/ui";
import { editServiceDocument, removeServiceDocument } from "@/server/actions/documents";
import type { serviceDocumentInput, serviceRecordTargets, serviceSelection } from "@/server/documents/service";
import { SERVICE_DOCUMENT_KINDS, type ServiceDocumentKind, type serviceDocument } from "@/db/schema/maintenance";
import { useAction } from "@/features/settings/actionClient";
import { AssetUploader } from "@/features/assets/AssetUploader";
import { ReferenceFilePicker } from "@/features/maintenance/ReferenceFilePicker";
import { ProviderPicker } from "@/features/providers/ProviderPicker";
import { confirmDiscardEdits, markEditorDirty } from "@/features/forms/unsaved";
import { readPrice } from "@/features/inventory/units";
import type { visitPaperwork } from "@/server/queries/documents";

export type ServiceTargets = ReturnType<typeof serviceRecordTargets> & { accountId: string };
export async function loadServiceTargets(fileId: string | undefined, signal: AbortSignal): Promise<ServiceTargets> {
  const query = fileId ? "?file=" + encodeURIComponent(fileId) : "";
  const reply = await fetch("/api/service-record/targets" + query, { signal, cache: "no-store" });
  if (!reply.ok) throw new Error("Cannot read service choices");
  return reply.json();
}

type RecordData = typeof serviceDocument.$inferSelect;
type SaveValues = z.input<typeof serviceDocumentInput> & { selection?: z.input<typeof serviceSelection> };
type ServiceFile = { id: string; name: string; equipmentId: string | null };
type Visit = ServiceTargets["bookings"][number]["visit"];

function visitChanged(previous: Visit | undefined, current: Visit | undefined) {
  return !!previous && (!current || previous.updatedAtMs !== current.updatedAtMs ||
    previous.assetId !== current.assetId || previous.providerId !== current.providerId ||
    previous.occurrenceId !== current.occurrenceId);
}

const field = "block min-h-11 w-full rounded border border-line bg-surface px-3";
const relationships = [
  ["assetId", "equipment", "Equipment"], ["bookingId", "bookings", "Booking"], ["completionId", "completions", "Completed work"],
] as const;
function kindLabel(kind: ServiceDocumentKind) { return kind[0]!.toUpperCase() + kind.slice(1); }

interface Props {
  targets: ServiceTargets;
  initial?: RecordData;
  attachmentId?: string;
  attachmentName?: string;
  defaultEquipmentId?: string;
  onSaved?: (id: string, papers?: ReturnType<typeof visitPaperwork>) => void;
  onCancel?: () => void;
}

export function ServiceDocumentForm({ targets: opened, initial: original, attachmentId: defaultAttachment, attachmentName, defaultEquipmentId, onSaved, onCancel }: Props) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const pickerId = useId();
  const amountId = useId();
  // Freeze the choices that the person saw. A parked form must not silently
  // switch to a new visit revision when its server component refreshes.
  const [targets, setTargets] = useState(opened);
  const [initial] = useState(original);
  const accountId = targets.accountId;
  const [stale, setStale] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState("");
  const visit = targets.expectedVisit;
  const [issuer, setIssuer] = useState(initial?.providerId ?? "");
  const initialLinks = visit ? {
    assetId: visit.assetId, bookingId: visit.type === "booking" ? visit.id : null,
    completionId: visit.type === "completion" ? visit.id : null,
  } : { assetId: initial ? initial.assetId : defaultEquipmentId ?? null,
    bookingId: initial?.bookingId ?? null, completionId: initial?.completionId ?? null };
  const [chosen, setChosen] = useState(initialLinks);
  // An upload may finish after a manual equipment choice.
  const fromFile = useRef(false);
  const booking = targets.bookings.find(item => item.id === chosen.bookingId);
  const work = targets.completions.find(item => item.id === chosen.completionId);
  const picked = [work?.visit, booking?.visit].filter(item => item != null);
  const hasHistoricalLink = Boolean((booking && !booking.visit) || (work && !work.visit));
  const newVisit = (work && work.id !== initial?.completionId) || (booking && booking.id !== initial?.bookingId);
  // Derive a unit for a newly chosen visit only. Removing the visit also releases
  // its unit, but never removes equipment picked separately or an existing filing.
  const unitId = work?.assetId ?? booking?.assetId ?? null;
  const links = { ...chosen, assetId: chosen.assetId ?? (newVisit ? unitId : null) };
  const providers = visit ? [visit] : picked;
  const suggestions = providers.flatMap((source, index) => {
    const provider = targets.providers.find(item => item.id === source.providerId);
    return provider && !providers.slice(0, index).some(item => item.providerId === provider.id)
      ? [{ ...provider, type: source.type }] : [];
  });
  const [linkError, setLinkError] = useState("");
  const [amountError, setAmountError] = useState("");
  const [attachment, setAttachment] = useState<ServiceFile | null>(() => {
    const id = initial?.attachmentId ?? defaultAttachment;
    return id ? { id, name: attachmentName || "Current file", equipmentId: opened.fileEquipmentId } : null;
  });
  const [uploading, setUploading] = useState(false);
  const submitted = useRef<SaveValues | null>(null);
  const fileUnit = !visit && !initial && attachment?.equipmentId &&
    !links.assetId && !unitId && targets.equipment.find(item => item.id === attachment.equipmentId);
  function choose(key: typeof relationships[number][0], id: string | null, file = false) {
    setChosen(previous => ({ ...previous, [key]: id }));
    if (key === "assetId") fromFile.current = file;
    setLinkError("");
    setRefreshMessage("");
    if (formRef.current) markEditorDirty(formRef.current);
  }
  function chooseIssuer(id: string) {
    setIssuer(id);
    if (formRef.current) markEditorDirty(formRef.current);
  }
  function chooseFile(file: { id: string; name: string; equipmentId?: string | null } | null, lookUpEquipment = false) {
    if (!formRef.current || file?.id === attachment?.id) return;
    const releaseEquipment = fromFile.current;
    if (releaseEquipment) choose("assetId", null);
    const selectedFile = file && { id: file.id, name: file.name, equipmentId: file.equipmentId ?? null };
    setAttachment(selectedFile);
    markEditorDirty(formRef.current);
    if (!selectedFile || !lookUpEquipment || visit || initial || unitId || (chosen.assetId && !releaseEquipment)) return;
    // Only borrow a hint for this exact selection. A late reply must never
    // replace another file, a refreshed hint, or the visits the user saw.
    void loadServiceTargets(selectedFile.id, AbortSignal.timeout(12_000)).then(next => {
      if (next.accountId !== accountId || !next.fileEquipmentId) return;
      setAttachment(current => current === selectedFile ? { ...current, equipmentId: next.fileEquipmentId } : current);
    }).catch(() => { /* Choosing equipment manually remains available. */ });
  }
  const selected = relationships.flatMap(([key, group, label]) => {
    const id = links[key];
    if (!id) return [];
    const target = targets[group].find(item => item.id === id);
    const detail = target && "statusLabel" in target ? [target.detail, target.statusLabel].filter(Boolean).join(" · ")
      : !links.assetId ? target?.detail : undefined;
    return [{ key, label, name: target?.name ?? "Unavailable record", detail }];
  });
  const options = visit || hasHistoricalLink ? [] : relationships.flatMap(([key, group, label]) => links[key] ? [] :
    targets[group].filter(item => {
      if (!("visit" in item)) return !unitId || item.id === unitId;
      return item.visit && (!links.assetId || !item.assetId || links.assetId === item.assetId) &&
        picked.every(other => other.occurrenceId === item.visit?.occurrenceId &&
          (!other.assetId || !item.assetId || other.assetId === item.assetId));
    }).map(item => ({ value: `${key}:${item.id}`, label: item.name, hint: [label, item.detail].filter(Boolean).join(" · "), key, id: item.id })));
  const save = useAction(async (input: unknown) => {
    const reply = await editServiceDocument(input);
    if (!reply.ok && !visit && (reply.error === "service_visit_changed" || reply.error === "service_file_changed")) {
      setStale(true);
    }
    return reply;
  }, {
    successTitle: visit ? "Saved to this visit" : initial ? "Service record saved" : undefined, showErrorToast: false,
    keepUnconfirmedOn: ["filing_account_changed", "unauthorized"],
    messages: { service_record_request_conflict: "This save already recorded different service details. Reopen the record before editing it.",
      filing_account_changed: "Sign back in to the account that opened this form to save your document.",
      service_file_changed: "This file’s equipment links changed. Refresh the choices and check the equipment. Your entries are still here.",
      service_visit_changed: visit ? "This visit changed or was voided. Check the latest task before filing. Your entries are still here."
        : "This visit changed. Refresh the choices and check the visit. Your entries are still here.",
      document_changed: "This service record changed elsewhere. Reload before editing it again.",
      document_relationship_not_found: "A linked record is no longer available. Review the links and provider before saving." },
    onSuccess: result => {
      onSaved?.(result.id, "papers" in result ? result.papers : undefined);
      if (visit) return;
      if (initial) router.refresh();
      else router.push(`/documents/${result.id}`);
    },
    onError: () => { if (detailsRef.current) detailsRef.current.open = true; },
  });
  const remove = useAction(removeServiceDocument, { successTitle: "Service record removed. Original file retained.", onSuccess: () => router.push("/documents") });
  const writing = save.pending || remove.pending || refreshing;

  async function refreshChoices() {
    setRefreshing(true);
    setRefreshMessage("");
    try {
      const next = await loadServiceTargets(attachment?.id, AbortSignal.timeout(12_000));
      if (next.accountId !== accountId) {
        setRefreshMessage("Sign back in to the account that opened this form.");
        return;
      }
      // The server reports the first mismatch. A file and its selected visits
      // may have changed together. Keep explicit choices and original history.
      const releaseEquipment = fromFile.current && chosen.assetId !== next.fileEquipmentId;
      const releaseBooking = booking && booking.id !== initial?.bookingId &&
        visitChanged(booking.visit, next.bookings.find(item => item.id === booking.id)?.visit);
      const releaseWork = work && work.id !== initial?.completionId &&
        visitChanged(work.visit, next.completions.find(item => item.id === work.id)?.visit);
      setTargets(next);
      if (attachment) setAttachment({ ...attachment, equipmentId: next.fileEquipmentId });
      if (releaseEquipment) fromFile.current = false;
      setChosen({
        assetId: releaseEquipment ? null : chosen.assetId,
        bookingId: releaseBooking ? null : chosen.bookingId,
        completionId: releaseWork ? null : chosen.completionId,
      });
      setRefreshMessage([
        "Choices updated.",
        releaseEquipment && "Check the equipment.",
        releaseBooking && "Choose the current booking.",
        releaseWork && "Choose the current completed work.",
      ].filter(Boolean).join(" "));
      setStale(false);
      save.reset();
    } catch {
      setRefreshMessage("Couldn’t update the choices. Try again when connected.");
    } finally { setRefreshing(false); }
  }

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
      selection: !visit && (fromFile.current || picked.length) ? {
        fileEquipmentId: fromFile.current ? links.assetId ?? undefined : undefined,
        booking: booking?.visit ?? undefined, completion: work?.visit ?? undefined,
      } : undefined,
      expectedVisit: visit, attachmentId: attachment?.id ?? null, ...links, providerId: issuer || null, documentNo: val("documentNo"), notes: val("notes"),
      issuedOn: val("issuedOn"), validUntil: val("validUntil"), amountCents: price.cents, currency: val("currency") ?? undefined,
    };
    save.run({ ...submitted.current, expectedAccountId: accountId, requestId: save.idempotencyKey });
  }

  return (
    <form ref={formRef} data-unsaved className="space-y-4 rounded-lg border border-line p-4" onSubmit={submit}>
      <fieldset disabled={writing || save.unconfirmed} className="grid min-w-0 gap-3 sm:grid-cols-2">
        <legend className="mb-3 text-base font-semibold">{initial ? "Edit service record" : "New service record"}</legend>
        <div className="min-w-0 space-y-2 sm:col-span-2">
          {refreshMessage && <p role="status" className="text-sm">{refreshMessage}</p>}
          {selected.length > 0 && <ul aria-label="Linked records" className="space-y-1">
            {selected.map(item => <li key={item.key} className="flex items-center justify-between gap-2 rounded-md bg-surface-2 px-2">
              <span className="min-w-0 break-words py-1 text-sm"><span className="text-ink-2">{item.label} · </span>{item.name}
                {item.detail && (!visit || item.key === "assetId") && <span className="block text-xs text-ink-2">{item.detail}</span>}
              </span>
              {!visit && (item.key === "assetId" && !chosen.assetId
                ? <span className="shrink-0 text-xs text-ink-2">From visit</span>
                : <Button size="sm" variant="ghost" aria-label={`Remove ${item.label.toLowerCase()} link to ${item.name}`}
                  onClick={() => choose(item.key, null)}>Remove</Button>)}
            </li>)}
          </ul>}
          {fileUnit && <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line px-3 py-2 text-sm">
            <span className="min-w-0 [overflow-wrap:anywhere]">Filed with <strong>{fileUnit.name}</strong>
              {fileUnit.detail && <span className="block text-xs text-ink-2">{fileUnit.detail}</span>}</span>
            <Button size="sm" variant="secondary" onClick={() => choose("assetId", fileUnit.id, true)}>Use this equipment</Button>
          </div>}
          {(options.length > 0 || !selected.length) && <Field id={pickerId} label={selected.length ? "Add another related record" : "Equipment, booking or completed work"}
            required={!selected.length} error={linkError || undefined}
            help={!selected.length && !options.length ? "Add equipment or record a booking or completed work first." : undefined}>
            {({ id, describedBy, invalid }) => <Select id={id} value="" options={options} disabled={!options.length || writing || save.unconfirmed}
              invalid={invalid} describedBy={describedBy} placeholder="Choose a record"
              onValueChange={value => {
                const target = options.find(item => item.value === value);
                if (target) choose(target.key, target.id);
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
        <fieldset className="min-w-0 space-y-2 sm:col-span-2" disabled={uploading} aria-label="Service document file">
          <ReferenceFilePicker fileName={attachment?.name ?? null} fileLabel="File attached"
            onChoose={file => chooseFile(file)} onRemove={() => chooseFile(null)}>
            <AssetUploader accept="application/pdf,image/*" label={attachment ? "Replace attached file" : "Attach file"}
              inputLabel="Choose service document file" disabled={writing || save.unconfirmed} onUploadStateChange={setUploading}
              onUploaded={file => chooseFile({ id: file.id, name: file.title }, file.deduped)} />
          </ReferenceFilePicker>
          {uploading && <p role="status" className="text-sm">Uploading file. You can save when it finishes.</p>}
        </fieldset>
        {suggestions.map(suggested => <div key={suggested.id} className="flex flex-wrap items-center gap-2 text-sm sm:col-span-2">
          <span className="min-w-0 [overflow-wrap:anywhere]">{suggested.type === "booking" ? "Booked with" : "Work by"} {suggested.name}</span>
          <Button type="button" size="sm" variant="secondary" aria-pressed={issuer === suggested.id}
            onClick={() => chooseIssuer(issuer === suggested.id ? "" : suggested.id)}>
            {issuer === suggested.id ? "Remove as issuer" : "Use as issuer"}</Button>
        </div>)}
        {issuer && !suggestions.some(item => item.id === issuer) && <span className="text-sm sm:col-span-2">
          Issuer · {targets.providers.find(item => item.id === issuer)?.name ?? "Unavailable provider"}
        </span>}
        <details ref={detailsRef} open={initial ? true : undefined} onInvalidCapture={event => { event.currentTarget.open = true; }}
          className="rounded-lg border border-line sm:col-span-2">
          <summary className={`cursor-pointer rounded-lg px-3 py-2.5 text-sm font-medium ${focusRing}`}>{visit ? "Provider, dates and amount" : "More details"}</summary>
          <div className="grid gap-3 px-3 pb-3 sm:grid-cols-2">
            <Field label="Provider" className="sm:col-span-2">{({ id, describedBy }) =>
              <ProviderPicker id={id} describedBy={describedBy} value={issuer} emptyLabel="None" disabled={writing || save.unconfirmed}
                onValueChange={chooseIssuer} options={targets.providers.map(p => ({ value: p.id, label: p.name }))}
                onProviderAdded={provider => setTargets(current => ({
                  ...current, providers: [...current.providers, { id: provider.id, name: provider.name }],
                }))} />}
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
      {stale && <Button variant="secondary" disabled={writing || uploading || save.unconfirmed}
        onClick={() => void refreshChoices()}>Refresh choices</Button>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={save.pending} disabled={uploading || refreshing || remove.pending || (!selected.length && !options.length)}>
          {save.unconfirmed ? "Confirm previous save" : "Save service record"}
        </Button>
        {onCancel && <Button type="button" variant="ghost" disabled={writing || uploading || save.unconfirmed} onClick={() => {
          if (!initial || confirmDiscardEdits(formRef.current)) onCancel();
        }}>{initial ? "Cancel editing" : "Cancel service record"}</Button>}
        {initial && <Button variant="danger" loading={remove.pending} disabled={uploading || refreshing || save.pending || save.unconfirmed} onClick={() => {
          if (window.confirm("Remove this service record? Its original file will be kept.")) remove.run({ id: initial.id });
        }}>Remove record</Button>}
      </div>
    </form>
  );
}

export function ServiceDocumentDetails({ record, targets, attachmentName }: { record: RecordData; targets: ServiceTargets; attachmentName?: string }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return <ServiceDocumentForm initial={record} targets={targets} attachmentName={attachmentName}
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
