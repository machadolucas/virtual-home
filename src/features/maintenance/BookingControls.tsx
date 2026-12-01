"use client";
/**
 * Changing or cancelling a booking that has already been recorded.
 *
 * The counterpart to `BookDialog`, and the reason it exists: appointments move. Without this the
 * only booking a task could ever have was the first one somebody typed — the "Book a professional"
 * action hides itself once `service_booking_id` is set, so a wrong date or a provider who never
 * turned up had no way back out.
 *
 * The wording carries the same rule as booking itself (§3.2, binding policy 3): **none of these
 * statuses completes the task.** "Attended" says a person came; only a recorded completion says
 * the work was done. Cancelling clears the decorator, so the task leaves the waiting group and
 * "Book a professional" comes back.
 */
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { clearEditorDirty, confirmDiscardEdits, markEditorDirty } from "@/features/forms/unsaved";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { bookingConflict, type BookingReview } from "./bookingEdit";
import { CalendarCog } from "lucide-react";
import { Button, Dialog, Field, Input, Select } from "@/ui";
import type { BookingStatus } from "@/db/schema/maintenance";
import { ProviderPicker, type ProviderChoice } from "@/features/providers/ProviderPicker";
import { updateBooking } from "@/server/actions/maintenance/bookings";
import { messageFor, useAction } from "./useAction";

const STATUS_OPTIONS: { value: BookingStatus; label: string; hint: string }[] = [
  { value: "requested", label: "Asked, not confirmed", hint: "The request is out; nothing agreed." },
  { value: "confirmed", label: "Confirmed", hint: "They have agreed to come." },
  { value: "rescheduled", label: "Rescheduled", hint: "Moved to a different date." },
  {
    value: "attended",
    label: "They came",
    hint: "Still not a completion — record what was done separately.",
  },
  { value: "no_show", label: "They did not come", hint: "Kept on the record rather than deleted." },
  {
    value: "cancelled",
    label: "Cancelled",
    hint: "Clears the appointment from this task and offers booking again.",
  },
];

export interface BookingControlsProps {
  occurrenceId: string;
  bookingId: string;
  updatedAtMs: number;
  status: BookingStatus;
  scheduledLocalDate: string | null;
  windowNote: string | null;
  reference: string | null;
  startTime?: string;
  endTime?: string;
  providerId?: string;
  providers?: readonly ProviderChoice[];
  contactNote?: string | null;
}

export function BookingControls({
  occurrenceId,
  bookingId,
  updatedAtMs,
  status,
  scheduledLocalDate,
  windowNote,
  reference, startTime = "", endTime = "", providerId = "", providers = [], contactNote,
}: BookingControlsProps) {
  const router = useRouter();
  const active = useRecordActivity();
  const scope = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const saved: BookingReview = {
    updatedAtMs, status, date: scheduledLocalDate ?? "", note: windowNote ?? "", reference: reference ?? "",
    start: startTime, end: endTime, providerId, providerName: providers.find(p => p.value === providerId)?.label ?? "",
    contact: contactNote ?? "",
  };
  const [reviewed, setReviewed] = useState(saved);
  const [draft, setDraft] = useState<BookingReview | null>(null);
  const [addedProviders, setAddedProviders] = useState<ProviderChoice[]>([]);
  const values = draft ?? reviewed;
  const { status: nextStatus, date, start, end, note, contact, reference: ref, providerId: chosenProvider } = values;
  const [submitted, setSubmitted] = useState<ReturnType<typeof bookingInput> | null>(null);

  // The dialog is portaled. Its dirty marker belongs to the task sheet that retains the draft.
  function clearDraft() {
    if (scope.current) clearEditorDirty(scope.current);
    setDraft(null);
    setSubmitted(null);
  }
  useEffect(() => {
    const owner = scope.current;
    return () => { if (owner) clearEditorDirty(owner); };
  }, []);
  function edit<K extends keyof BookingReview>(field: K, value: BookingReview[K]) {
    if (value === values[field]) return;
    if (scope.current) markEditorDirty(scope.current);
    setDraft(current => ({ ...(current ?? reviewed), [field]: value }));
  }

  const { run, pending, failure, clearFailure, requestKey } = useAction(updateBooking, {
    success: "Booking updated. The task still needs a recorded completion.",
    inlineErrors: true,
    onDone: () => { clearDraft(); setOpen(false); },
  });
  const changed = failure?.error === "booking_changed";
  // Other dirty editors can keep the task’s server-rendered props frozen across a refresh.
  const conflict = changed ? bookingConflict.safeParse(failure.details) : null;
  const retry = failure?.error === "connection_lost" || failure?.error === "internal" ? submitted : null;
  const options = [...providers, ...addedProviders.filter(p => !providers.some(existing => existing.value === p.value))];
  if (reviewed.providerName && !options.some(p => p.value === reviewed.providerId)) {
    options.push({ value: reviewed.providerId, label: reviewed.providerName });
  }

  function bookingInput() {
    return {
      bookingId,
      occurrenceId,
      expectedUpdatedAtMs: values.updatedAtMs,
      status: nextStatus,
      // An emptied date means no date was agreed.
      scheduledDate: date || null,
      startTime: date && start ? start : null,
      endTime: date && end ? end : null,
      providerId: chosenProvider || undefined,
      contactNote: contact || null,
      windowNote: note.trim() || null,
      reference: ref.trim() || null,
      idempotencyKey: requestKey,
    };
  }

  function loadSavedBooking(snapshot: BookingReview) {
    clearDraft();
    setReviewed(snapshot);
    clearFailure();
  }

  return (
    <span ref={scope} data-unsaved>
    <Dialog
      open={active && open}
      onOpenChange={(next) => {
        if (pending) return;
        if (next && !draft && !retry) {
          loadSavedBooking(saved.updatedAtMs >= reviewed.updatedAtMs ? saved : reviewed);
        }
        setOpen(next);
      }}
      size="sm"
      trigger={
        <Button variant="secondary" size="sm" icon={<CalendarCog aria-hidden="true" />}>
          Change or cancel the booking
        </Button>
      }
      title="Change or cancel the booking"
      description="Updates the appointment only. The due date, the reminders and the history are untouched — and none of these statuses records the work as done."
      footer={
        <>
          <Button variant="ghost" onClick={() => {
            if (!retry) {
              if (!confirmDiscardEdits(scope.current)) return;
              clearDraft();
              clearFailure();
              if (draft) router.refresh();
            }
            setOpen(false);
          }} disabled={pending}>
            {retry ? "Close for now" : draft ? "Discard changes" : "Leave it as it is"}
          </Button>
          <Button
            variant={nextStatus === "cancelled" ? "danger" : "primary"}
            loading={pending}
            disabled={changed}
            onClick={() => {
              const input = retry ?? bookingInput();
              if (scope.current) markEditorDirty(scope.current);
              setSubmitted(input);
              void run(input);
            }}
          >
            {retry ? "Retry booking update" : nextStatus === "cancelled" ? "Cancel the booking" : "Save the booking"}
          </Button>
        </>
      }
    >
      <fieldset disabled={pending || retry !== null} className="flex min-w-0 flex-col gap-4">
        <Field label="Where this booking stands" required>
          {({ id, describedBy }) => (
            <Select
              id={id}
              describedBy={describedBy}
              value={nextStatus}
              onValueChange={(value) => edit("status", value as BookingStatus)}
              options={STATUS_OPTIONS}
            />
          )}
        </Field>

        {/* No `min`, unlike the booking dialog: this form is also how a past appointment is
            marked as attended or a no-show, and that date is behind us by definition. */}
        <Field label="Date" help="Leave empty if there is no agreed date.">
          {({ id, describedBy }) => (
            <Input
              id={id}
              type="date"
              value={date}
              aria-describedby={describedBy}
              onChange={(event) => edit("date", event.target.value)}
            />
          )}
        </Field>

        <div className="grid grid-cols-2 gap-3"><Field label="From">{({ id }) => <Input id={id} type="time" value={start} disabled={!date} onChange={(e) => edit("start", e.target.value)} />}</Field><Field label="To">{({ id }) => <Input id={id} type="time" value={end} disabled={!date} onChange={(e) => edit("end", e.target.value)} />}</Field></div>
        <Field label="Provider">{({ id }) => <ProviderPicker id={id} value={chosenProvider} onValueChange={value => edit("providerId", value)} options={options}
          onProviderAdded={p => setAddedProviders(current => [...current, { value: p.id, label: p.name, hint: p.trade ?? undefined }])} />}</Field>
        <Field label="Contact note">{({ id }) => <Input id={id} value={contact} onChange={(e) => edit("contact", e.target.value)} maxLength={4000} />}</Field>

        <Field label="Window as they described it" help="“Between 8 and 12” is a real answer.">
          {({ id, describedBy }) => (
            <Input
              id={id}
              value={note}
              aria-describedby={describedBy}
              onChange={(event) => edit("note", event.target.value)}
            />
          )}
        </Field>

        <Field label="Their booking reference">
          {({ id }) => (
            <Input id={id} value={ref} onChange={(event) => edit("reference", event.target.value)} />
          )}
        </Field>

        {nextStatus === "cancelled" ? (
          <p className="rounded-md border border-line bg-surface-2 px-3 py-2 text-sm text-ink-2">
            The appointment stays on the record as cancelled — nothing is deleted. This task drops
            out of the waiting group and can be booked again.
          </p>
        ) : null}
      </fieldset>

      {failure !== null ? (
        <div className="mt-4 grid gap-2">
          <p role="alert" className="rounded-md border border-overdue/45 bg-overdue-soft px-3 py-2 text-sm text-overdue">
            {messageFor(failure)}
          </p>
          {conflict?.success && <Button size="sm" className="w-fit" onClick={() => {
            loadSavedBooking(conflict.data.latest);
            router.refresh();
          }}>
            Load latest booking
          </Button>}
        </div>
      ) : null}
    </Dialog>
    </span>
  );
}
