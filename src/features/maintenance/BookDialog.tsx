"use client";

import { useCallback, useEffect, useId, useRef, useState, type RefObject } from "react";
import { CalendarPlus } from "lucide-react";
import { Button, Checkbox, Dialog, Field, Input, Textarea } from "@/ui";
import { isValidLocalDate } from "@/domain/time";
import { clearEditorDirty, confirmDiscardEdits, markEditorDirty } from "@/features/forms/unsaved";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { ProviderPicker } from "@/features/providers/ProviderPicker";
import { ProviderContactLink } from "@/features/providers/ProviderContactLink";
import type { SavedProvider } from "@/features/providers/ProviderForm";
import { bookProfessional } from "@/server/actions/maintenance/bookings";
import { messageFor, useAction } from "./useAction";
import { formatDate } from "./dueDate";

export type BookDialogProvider = SavedProvider;

export interface BookDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  occurrenceId: string;
  dueDate: string;
  today: string;
  limitDate: string;
  providers: readonly BookDialogProvider[];
  defaultProviderId: string | null;
}

export function BookDialog({
  open,
  onOpenChange,
  onDone,
  returnFocusRef,
  occurrenceId,
  dueDate,
  today,
  limitDate,
  providers,
  defaultProviderId,
}: BookDialogProps) {
  const active = useRecordActivity();
  const name = useId();
  // Keep the draft with the task even when the dialog's portal has unmounted.
  const draftScope = useRef<HTMLSpanElement>(null);
  const markDraft = useCallback(() => {
    if (draftScope.current) markEditorDirty(draftScope.current);
  }, []);
  const trackFields = useCallback((fieldset: HTMLFieldSetElement | null) => {
    if (!fieldset) return;
    fieldset.addEventListener("input", markDraft);
    fieldset.addEventListener("change", markDraft);
    return () => {
      fieldset.removeEventListener("input", markDraft);
      fieldset.removeEventListener("change", markDraft);
    };
  }, [markDraft]);
  useEffect(() => {
    const scope = draftScope.current;
    return () => { if (scope) clearEditorDirty(scope); };
  }, []);
  const [providerId, setProviderId] = useState(defaultProviderId ?? "");
  const [addedProviders, setAddedProviders] = useState<SavedProvider[]>([]);
  // The dialog portal unmounts while parked. Keep new contacts beside the rest of the booking draft.
  const choices = [...providers, ...addedProviders.filter(added => !providers.some(row => row.id === added.id))];
  const selected = choices.find(row => row.id === providerId);
  const [status, setStatus] = useState<"requested" | "confirmed">("requested");
  const [date, setDate] = useState("");
  const [startTime, setStartTime] = useState("");
  const [endTime, setEndTime] = useState("");
  const [windowNote, setWindowNote] = useState("");
  const [reference, setReference] = useState("");
  const [contactNote, setContactNote] = useState("");
  const [alsoPostpone, setAlsoPostpone] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [submitted, setSubmitted] = useState<ReturnType<typeof bookingInput> | null>(null);
  const agreed = status === "confirmed";
  const booking = useAction(bookProfessional, {
    inlineErrors: true,
    onDone: () => {
      if (draftScope.current) clearEditorDirty(draftScope.current);
      onDone();
    },
  });
  const failure = booking.failure;
  const retry = failure?.error === "connection_lost" || failure?.error === "internal" ? submitted : null;
  const validDate = date !== "" && isValidLocalDate(date);
  const dateError = date !== "" && !validDate ? "Enter a valid calendar date." : null;
  const timeError = endTime && !startTime ? "Choose a start time before entering an end time." :
    startTime && endTime && endTime < startTime ? "The end time cannot be before the start time." : null;
  const hiddenError = !agreed && !detailsOpen ? dateError ?? timeError : null;
  const canSubmit = providerId !== "" && (!agreed || validDate) && !dateError && !timeError;
  const dueDateRestriction = validDate && date < today ? "Use today or a later date to move the due date." :
    validDate && date > limitDate ? `The latest allowed due date is ${formatDate(limitDate)}.` : null;

  function bookingInput() {
    return {
      occurrenceId,
      providerId,
      status,
      scheduledDate: date || undefined,
      startTime: startTime || undefined,
      endTime: endTime || undefined,
      windowNote: windowNote.trim() || null,
      reference: reference.trim() || null,
      contactNote: contactNote.trim() || null,
      alsoPostponeToAppointment: alsoPostpone && validDate && dueDateRestriction === null,
      idempotencyKey: booking.requestKey,
    };
  }

  const dateField = (
    <Field
      label={agreed ? "Appointment date" : "Proposed date"}
      required={agreed}
      error={dateError ?? undefined}
      help={agreed ? undefined : "Use this if you suggested a day."}
    >
      {({ id, describedBy, invalid }) => (
        <Input
          id={id}
          type="date"
          value={date}
          required={agreed}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(event) => {
            setDate(event.target.value);
            setAlsoPostpone(false);
            if (!event.target.value) {
              setStartTime("");
              setEndTime("");
            }
          }}
        />
      )}
    </Field>
  );
  const timeFields = validDate ? (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="From (optional)">
        {({ id }) => <Input id={id} type="time" value={startTime} onChange={(event) => setStartTime(event.target.value)} />}
      </Field>
      <Field label="To (optional)" error={timeError ?? undefined}>
        {({ id, describedBy, invalid }) => (
          <Input id={id} type="time" aria-describedby={describedBy}
            aria-invalid={invalid || undefined} value={endTime} onChange={(event) => setEndTime(event.target.value)} />
        )}
      </Field>
    </div>
  ) : null;

  return (
    <>
      <span ref={draftScope} data-unsaved hidden />
      <Dialog
        open={active && open}
        onOpenChange={(next) => { if (!booking.pending) onOpenChange(next); }}
        returnFocusRef={returnFocusRef}
        title="Book a professional"
        description="Contact the provider, then record your request or the agreed appointment. Log the work after the visit."
        footer={
          <>
            <Button variant="ghost" disabled={booking.pending} onClick={() => {
              if (retry) onOpenChange(false);
              else if (confirmDiscardEdits(draftScope.current)) onDone();
            }}>
              {retry ? "Close for now" : "Discard draft"}
            </Button>
            <Button
              variant="primary"
              loading={booking.pending}
              disabled={!retry && !canSubmit}
              icon={<CalendarPlus aria-hidden="true" />}
              onClick={() => {
                const input = retry ?? bookingInput();
                // Request and provider defaults can produce a valid booking without any field events.
                markDraft();
                setSubmitted(input);
                void booking.run(input);
              }}
            >
              {retry ? "Confirm saved booking" : agreed ? "Record appointment" : "Record request"}
            </Button>
          </>
        }
      >
        <fieldset ref={trackFields} disabled={booking.pending || retry !== null}
          className="flex min-w-0 flex-col gap-4">
          <Field label="Provider" required>
            {({ id, describedBy }) => (
              <ProviderPicker
                id={id}
                describedBy={describedBy}
                value={providerId}
                onValueChange={(value) => {
                  if (value !== providerId) markDraft();
                  setProviderId(value);
                }}
                onProviderAdded={added => setAddedProviders(current => [...current, added])}
                options={choices.map((row) => ({
                  value: row.id,
                  label: row.name,
                  hint: [row.trade, row.phone].filter(Boolean).join(" · ") || undefined,
                }))}
              />
            )}
          </Field>
          {selected && (selected.phone || selected.email) && (
            <div role="group" aria-label={`Contact ${selected.name}`} className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {selected.phone && <ProviderContactLink kind="phone" value={selected.phone} providerName={selected.name} />}
              {selected.email && <ProviderContactLink kind="email" value={selected.email} providerName={selected.name} />}
            </div>
          )}
          <fieldset>
            <legend className="mb-1.5 text-sm font-medium text-ink">What has been arranged?</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {([
                ["requested", "Request sent", "Waiting for the provider to confirm."],
                ["confirmed", "Appointment agreed", "You and the provider agreed on a date."],
              ] as const).map(([value, label, hint]) => (
                <label key={value} className="flex cursor-pointer items-start gap-2 rounded-md border border-line p-3 has-checked:border-accent has-checked:bg-accent-soft has-focus-visible:outline-2 has-focus-visible:outline-ring">
                  <input type="radio" name={name} value={value} checked={status === value}
                    className="mt-1 shrink-0 accent-accent" aria-labelledby={`${name}-${value}`}
                    aria-describedby={`${name}-${value}-hint`}
                    onChange={() => { setStatus(value); setAlsoPostpone(false); }} />
                  <span>
                    <span id={`${name}-${value}`} className="block font-medium text-ink">{label}</span>
                    <span id={`${name}-${value}-hint`} className="block text-xs leading-5 text-ink-2">{hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          {agreed ? <>{dateField}{timeFields}</> : null}
          <details
            open={detailsOpen}
            onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
            className="rounded-md border border-line"
          >
            <summary className="cursor-pointer rounded-md px-3 py-2 font-medium focus-visible:outline-2 focus-visible:outline-offset-2">
              {agreed ? "More appointment details" : "Proposed date and notes"} (optional)
            </summary>
            <div className="flex flex-col gap-4 px-3 pb-3">
              {!agreed ? <>{dateField}{timeFields}</> : null}
              <Field label="Arrival window" help="For example, “between 8 and 12”.">
                {({ id, describedBy }) => (
                  <Input id={id} value={windowNote} maxLength={200} aria-describedby={describedBy}
                    onChange={(event) => setWindowNote(event.target.value)} />
                )}
              </Field>
              <Field label="Their booking reference">
                {({ id }) => <Input id={id} value={reference} maxLength={120} onChange={(event) => setReference(event.target.value)} />}
              </Field>
              <Field label="Note">
                {({ id }) => <Textarea id={id} rows={2} maxLength={4000} value={contactNote} onChange={(event) => setContactNote(event.target.value)} />}
              </Field>
              {validDate ? (
                <Checkbox checked={alsoPostpone && dueDateRestriction === null}
                  disabled={dueDateRestriction !== null}
                  onCheckedChange={(value) => {
                    setAlsoPostpone(value === true);
                    markDraft();
                  }}
                  label={`Also move the due date to ${formatDate(date)}`}
                  hint={dueDateRestriction ?? `Currently due ${formatDate(dueDate)}.`} />
              ) : null}
            </div>
          </details>
          {hiddenError ? <p role="alert" className="text-sm text-overdue">{hiddenError} Open Proposed date and notes to fix it.</p> : null}
        </fieldset>
        {failure ? (
          <p role="alert" className="mt-4 rounded-md border border-overdue/45 bg-overdue-soft px-3 py-2 text-sm text-overdue">
            {messageFor(failure)}
          </p>
        ) : null}
      </Dialog>
    </>
  );
}
