"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createProvider, updateProvider } from "@/server/actions/maintenance/providers";
import type { ProviderInput } from "@/server/services/providers";
import { confirmDiscardEdits } from "@/features/forms/unsaved";
import { useAction } from "@/features/settings/actionClient";
import { Button, Checkbox, Dialog, Field, Input, Textarea, focusRing } from "@/ui";

const basicFields = [
  ["name", "Name", "text", 200],
  ["trade", "Trade or service", "text", 80],
  ["phone", "Phone", "tel", 80],
  ["email", "Email", "email", 200],
] as const;
const additionalFields = [
  ["contactName", "Contact person", "text", 200],
  ["website", "Website", "url", 500],
  ["address", "Address", "text", 500],
  ["vatId", "Business / VAT number", "text", 80],
] as const;

export type SavedProvider = { id: string; name: string; trade: string | null; phone: string | null; email: string | null };

export function ProviderForm({ initial, providerId, onSaved, inlineDialog, finishEditing }: {
  initial?: ProviderInput; providerId?: string;
  finishEditing?: () => void;
  inlineDialog?: { open: boolean; onOpenChange: (open: boolean) => void };
  onSaved?: (provider: SavedProvider) => void;
}) {
  const router = useRouter();
  const [form, setForm] = useState<ProviderInput>(initial ?? { name: "" });
  const submitted = useRef(form);
  const formElement = useRef<HTMLFormElement>(null);
  const save = useAction(providerId ? updateProvider : createProvider, {
    successTitle: "Provider saved",
    showErrorToast: false,
    onSuccess: ({ providerId: id }) => {
      if (onSaved) {
        const { name, trade, phone, email } = submitted.current;
        onSaved({ id, name: name.trim(), trade: trade?.trim() || null, phone: phone?.trim() || null, email: email?.trim() || null });
        setForm({ name: "" });
      } else if (finishEditing) {
        finishEditing();
        router.refresh();
      } else {
        router.push(`/providers/${id}`);
        router.refresh();
      }
    },
  });

  // Native constraints and server validation can both reject a field in a closed disclosure.
  useEffect(() => {
    if (save.pending || !Object.keys(save.fieldErrors).length) return;
    const invalid = formElement.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (!invalid || invalid.closest('[inert], [aria-hidden="true"]')) return;
    const section = invalid.closest("details");
    if (section) section.open = true;
    const frame = requestAnimationFrame(() => invalid.focus());
    return () => cancelAnimationFrame(frame);
  }, [save.fieldErrors, save.pending]);

  function renderField([key, label, type, maxLength]: (typeof basicFields)[number] | (typeof additionalFields)[number]) {
    return (
      <Field key={key} label={label} required={key === "name"} error={save.fieldErrors[key]?.[0]}>
        {({ id, describedBy, invalid, errorId }) => (
          <Input id={id} type={type} required={key === "name"} value={form[key] ?? ""} maxLength={maxLength}
            aria-describedby={describedBy} aria-invalid={invalid || undefined} aria-errormessage={errorId}
            onChange={(event) => setForm({ ...form, [key]: event.target.value })} />
        )}
      </Field>
    );
  }

  const additional = (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">{additionalFields.map(renderField)}</div>
      <Field label="Notes" error={save.fieldErrors.notes?.[0]}>
        {({ id, describedBy, invalid, errorId }) => (
          <Textarea id={id} rows={3} maxLength={4000} value={form.notes ?? ""}
            aria-describedby={describedBy} aria-invalid={invalid || undefined} aria-errormessage={errorId}
            onChange={(event) => setForm({ ...form, notes: event.target.value })} />
        )}
      </Field>
      <Checkbox label="Preferred provider" checked={form.isPreferred ?? false} onCheckedChange={(checked) => setForm({ ...form, isPreferred: checked === true })} />
    </div>
  );

  const editor = (
    <form ref={formElement} data-unsaved className="flex flex-col gap-4" onSubmit={(event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!save.unconfirmed) submitted.current = form;
      save.run({ ...submitted.current, providerId, idempotencyKey: save.idempotencyKey });
    }}>
      <fieldset disabled={save.pending || save.unconfirmed} className="flex min-w-0 flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-2">{basicFields.map(renderField)}</div>
        {!inlineDialog && (providerId ? additional : (
          <details className="rounded-lg border border-line"
            onInvalidCapture={(event) => { event.currentTarget.open = true; }}>
            <summary className={`cursor-pointer rounded-lg px-3 py-2.5 text-sm font-medium ${focusRing}`}>More provider details</summary>
            <div className="px-3 pb-3">{additional}</div>
          </details>
        ))}
      </fieldset>
      {save.error && <p role="alert" className="text-sm text-overdue">{save.error}</p>}
      <div className="flex items-center gap-3">
        <Button type="submit" loading={save.pending} disabled={!form.name.trim()}>{save.unconfirmed ? "Confirm previous save" : "Save provider"}</Button>
        {!onSaved && !save.pending && !save.unconfirmed && (finishEditing
          ? <Button type="button" variant="ghost" onClick={() => {
            if (confirmDiscardEdits(formElement.current)) finishEditing();
          }}>Cancel</Button>
          : <Link href="/providers" className="text-sm text-ink-2">Cancel</Link>)}
      </div>
    </form>
  );

  if (!inlineDialog) return editor;
  return (
    <Dialog open={inlineDialog.open} onOpenChange={(open) => {
      if (save.pending) return;
      if (!open && !save.unconfirmed) {
        setForm({ name: "" });
        save.reset();
      }
      inlineDialog.onOpenChange(open);
    }} title="Add provider" description="You can add more contact details from Providers later.">
      {editor}
    </Dialog>
  );
}
