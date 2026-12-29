"use client";
/**
 * The completion form — the one place work is recorded as done and stock leaves the shelf.
 *
 * Two things here are load-bearing rather than cosmetic:
 *
 *  1. **`requestId` covers one submit and every resubmit of it.** If the first attempt actually
 *     committed but the response was lost, the retry is an idempotent replay, not a second
 *     completion and a second deduction (§5.1 step 1). It is replaced only after a success, so
 *     completing a reopened task never replays the completion that was voided.
 *  2. **Insufficient stock is not an error the form swallows.** The server refuses to guess (§5.3);
 *     the response comes back with a line-by-line list, every field the user typed is still here,
 *     and each short line gets the three honest choices. Submitting again carries the same
 *     `requestId`.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { AlertTriangle, Check, ChevronDown, PackageX } from "lucide-react";
import {
  Button,
  Checkbox,
  Dialog,
  Field,
  Input,
  RadioGroup,
  Select,
  Textarea,
} from "@/ui";
import type { ReplacementReason } from "@/db/schema/assets";
import { canSuggestPerformer, matchesBookedVisit, type BookedVisit } from "@/domain/booking";
import { isValidLocalDate, isValidLocalTime } from "@/domain/time";
import { COMPLETION_MATERIAL_LIMIT } from "@/domain/materialLimits";
import { clearEditorDirty, markEditorDirty, recordHasUnsavedEdits } from "@/features/forms/unsaved";
import { useRecordActivity } from "@/features/records/RecordActivity";
import type { ButtonProps } from "@/ui/Button";
import { completeTask } from "@/server/actions/maintenance/complete";
import { submittedReading, useTaskReadings, type ReadingDraft } from "./TaskReadings";
import { CompletionSupplyPicker } from "./CompletionSupplyPicker";
import { messageFor, useAction } from "./useAction";
import { emptyReplacement, replacementDetails, ReplacementProduct, type SavedProduct } from "@/features/assets/ReplacementProduct";
import { formatDate, formatMonth } from "./dueDate";
import {
  addedSupplyDraft,
  changeQuantity,
  describeSource,
  formatQty,
  missingRequired,
  prefillMaterials,
  qtyStep,
  resolutionsComplete,
  reviewSupplies,
  submittedSupply,
  type CompletionSupply,
  type MaterialLine,
  type SupplyDraft,
} from "./materials";

export interface CompleteDialogMember {
  id: string;
  name: string;
}

export interface CompleteDialogProvider {
  id: string;
  name: string;
  trade: string | null;
}

export type CompletionProduct = SavedProduct & { review: { assetId: string; updatedAtMs: number } };

interface CompletionFields {
  occurrenceId: string;
  title: string;
  targetLabel?: string;
  dueDate: string;
  today: string;
  viewerId: string;
  members: readonly CompleteDialogMember[];
  providers: readonly CompleteDialogProvider[];
  bookedVisit?: BookedVisit | null;
  materials: readonly MaterialLine[];
  estimatedMinutes: number | null;
  /** The unit being serviced, when there is one — enables the replacement section. */
  assetName: string | null;
  savedProduct?: CompletionProduct;
  /** A condition (battery) task: the completion is what records the replacement. */
  isConditionTask: boolean;
}

/** The three honest options for a short line, in the order §5.3 lists them. */
const SHORT_OPTIONS = [
  {
    value: "adjust_up",
    label: "Adjust stock up",
    hint: "The shelf had more than the ledger said. Records a correction, then consumes what you used.",
  },
  {
    value: "consume_available",
    label: "Consume what's there",
    hint: "Take the balance to zero and record that less was used than planned.",
  },
  {
    value: "note_discrepancy",
    label: "Note the discrepancy",
    hint: "Record what you used and leave the difference flagged for a stock take.",
  },
] as const;

interface ShortLine {
  partId: string;
  availableMilli: number;
  lotLabel: string | null;
}

function readShortLines(details: unknown): ShortLine[] {
  if (typeof details !== "object" || details === null) return [];
  const lines = (details as { lines?: unknown }).lines;
  if (!Array.isArray(lines)) return [];
  return lines.flatMap((line): ShortLine[] => {
    if (typeof line !== "object" || line === null) return [];
    const row = line as Record<string, unknown>;
    if (typeof row.partId !== "string" || typeof row.availableMilli !== "number") return [];
    return [
      {
        partId: row.partId,
        availableMilli: row.availableMilli,
        lotLabel: typeof row.lotLabel === "string" ? row.lotLabel : null,
      },
    ];
  });
}

const OUTCOMES: { value: "done" | "done_with_issues" | "partial"; label: string }[] = [
  { value: "done", label: "Done" },
  { value: "done_with_issues", label: "Done, but something needs watching" },
  { value: "partial", label: "Partly done" },
];

const REPLACEMENT_REASONS: { value: ReplacementReason; label: string }[] = [
  { value: "failure", label: "It failed" },
  { value: "end_of_life", label: "End of life" },
  { value: "upgrade", label: "Upgrade" },
  { value: "damage", label: "Damage" },
  { value: "recall", label: "Recall" },
  { value: "other", label: "Other" },
];

export function CompleteDialog({
  trigger, allowRecordLink = false,
  ...fields
}: CompletionFields & { allowRecordLink?: boolean; trigger: Pick<ButtonProps, "variant" | "size" | "className" | "icon" | "children"> }) {
  const active = useRecordActivity();
  const readings = useTaskReadings();
  const [open, setOpen] = useState(false);
  const [hasDraft, setHasDraft] = useState(false);
  const [recorded, setRecorded] = useState(false);
  const pathname = usePathname();
  const view = useSearchParams().get("view");
  const taskHref = `/tasks/${fields.occurrenceId}`;
  // The URL opens this form once the parent sheet is active. The canonical task title still opens
  // its reading view, including when a draft from this shortcut is parked in the same record.
  const linkedOpen = active && !recorded && allowRecordLink && pathname === taskHref && view === "record-work" &&
    (hasDraft || !recordHasUnsavedEdits(taskHref, readings.drafts.map(item => item.scope)));
  // Retain the form before its first input. Updating this parent from the native field listener
  // would rerender a controlled field before React receives the new value.
  if (linkedOpen && !hasDraft) setHasDraft(true);
  const opener = useRef<HTMLButtonElement>(null);
  // The dialog portal unmounts on dismissal. Its draft belongs to the retained task record.
  const draftScope = useRef<HTMLSpanElement>(null);
  const markDraft = useCallback(() => {
    if (draftScope.current) markEditorDirty(draftScope.current);
  }, []);

  useEffect(() => {
    const scope = draftScope.current;
    return () => { if (scope) clearEditorDirty(scope); };
  }, []);

  function close(discard: boolean, completed = false) {
    // The successful action refreshes this route. Replacing the URL at the same time can
    // reload the task as a direct visit and lose the filtered list that opened it.
    if (completed) setRecorded(true);
    if (!completed && allowRecordLink) {
      const url = new URL(window.location.href);
      if (url.pathname === taskHref && url.searchParams.get("view") === "record-work") {
        url.searchParams.delete("view");
        const { vhRecord, vhEditorGuard } = window.history.state ?? {};
        window.history.replaceState({ vhRecord, vhEditorGuard }, "", url);
      }
    }
    setOpen(false);
    setHasDraft(!discard);
    if (discard && draftScope.current) clearEditorDirty(draftScope.current);
  }

  return (
    <>
      <span ref={draftScope} data-unsaved hidden />
      <Button
        {...trigger}
        ref={opener}
        aria-haspopup="dialog"
        onClick={() => {
          setHasDraft(true);
          setOpen(true);
        }}
      />
      {hasDraft || linkedOpen ? (
        <CompletionDraft
          {...fields}
          open={active && (open || linkedOpen)}
          returnFocusRef={opener}
          onEdit={markDraft}
          onDismiss={() => close(false)}
          onFinish={completed => close(true, completed)}
        />
      ) : null}
    </>
  );
}

function CompletionDraft({
  open,
  returnFocusRef,
  onEdit,
  onDismiss,
  onFinish,
  occurrenceId,
  title,
  targetLabel: initialTargetLabel,
  dueDate,
  today,
  viewerId,
  members,
  providers,
  bookedVisit,
  materials,
  estimatedMinutes,
  assetName: initialAssetName,
  savedProduct: initialProduct,
  isConditionTask,
}: CompletionFields & {
  open: boolean;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  onEdit: () => void;
  onDismiss: () => void;
  onFinish: (completed: boolean) => void;
}) {
  const readings = useTaskReadings();
  const [token] = useState(() => Symbol());
  const sending = useRef(false);
  const reviewTarget = useRef<HTMLElement | null>(null);
  const dialogFocus = useMemo(() => ({
    get current() { return reviewTarget.current ?? returnFocusRef.current; },
  }), [returnFocusRef]);
  const release = readings.release;
  useEffect(() => {
    return () => release(token);
  }, [release, token]);

  const trackFields = useCallback((fieldset: HTMLFieldSetElement | null) => {
    if (!fieldset) return;
    function track(event: Event) {
      if (event.target instanceof Element && event.target.closest("[data-supply-search]")) return;
      onEdit();
    }
    // Select reports changes on its trigger because its options live in a separate portal.
    fieldset.addEventListener("input", track);
    fieldset.addEventListener("change", track);
    return () => {
      fieldset.removeEventListener("input", track);
      fieldset.removeEventListener("change", track);
    };
  }, [onEdit]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const [whenMode, setWhenMode] = useState<"now" | "date">("now");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [precision, setPrecision] = useState<"exact" | "day" | "month">("day");

  const [recorderId] = useState(viewerId);
  // A refreshed task must never authorize the replacement of a different or edited unit.
  const [{ assetName, targetLabel, savedProduct }] = useState({
    assetName: initialAssetName, targetLabel: initialTargetLabel, savedProduct: initialProduct,
  });
  const [manualPerformer, setManualPerformer] = useState(`user:${viewerId}`);
  // Keep the original choice for Undo. A changed appointment must never change a parked draft.
  const [selectedVisit, setSelectedVisit] = useState<BookedVisit | null>(null);
  const [rejectedVisit, setRejectedVisit] = useState<BookedVisit | null>(null);
  const performer = selectedVisit ? `provider:${selectedVisit.providerId}` : manualPerformer;
  const bookedProvider = bookedVisit && canSuggestPerformer(bookedVisit) &&
    (!rejectedVisit || !matchesBookedVisit(rejectedVisit, bookedVisit))
    ? providers.find(provider => provider.id === bookedVisit.providerId) : undefined;
  const [notes, setNotes] = useState("");
  const [effort, setEffort] = useState("");
  const [outcome, setOutcome] = useState<"done" | "done_with_issues" | "partial">("done");

  const [drafts, setDrafts] = useState<SupplyDraft[]>(() =>
    prefillMaterials(materials).map((line, index) => ({
      item: materials[index]!, quantity: String(line.actualQtyMilli / 1000),
    })),
  );
  const newlyAdded = useRef<string | null>(null);

  const [replacing, setReplacing] = useState(false);
  const [replacementReason, setReplacementReason] = useState<ReplacementReason>("end_of_life");
  const [newName, setNewName] = useState("");
  const [product, setProduct] = useState(emptyReplacement);
  const [cloneConsumables, setCloneConsumables] = useState(true);
  const [cloneHaLinks, setCloneHaLinks] = useState(false);

  // `requestKey` survives a refusal and is replaced after a success, which is exactly what
  // `requestId` needs: resubmitting after `insufficient_stock` must be the *same* request, and a
  // second completion of a reopened task must not replay the first one.
  const { run, pending, failure, clearFailure, requestKey } = useAction(completeTask, {
    success: "Completion recorded.",
    inlineErrors: true,
    reviewFailure: result => {
      if (result.error !== "insufficient_stock") return false;
      const short = readShortLines(result.details);
      setDrafts(current => current.map(draft => {
        const confirmed = short.find(line => line.partId === draft.item.partId);
        return confirmed ? { ...draft, confirmed, resolutionIfShort: undefined } : draft;
      }));
      return true;
    },
    onDone: () => {
      readings.clearSaved();
      release(token);
      onFinish(true);
    },
  });

  const submitted = useRef<ReturnType<typeof completionInput> | null>(null);
  const [confirmingPrevious, setConfirmingPrevious] = useState(false);
  const accountUnavailable = failure?.error === "completion_account_changed" || failure?.error === "unauthorized";
  const unconfirmed = failure?.error === "connection_lost" || failure?.error === "internal" ||
    (confirmingPrevious && accountUnavailable);

  useEffect(() => {
    if (failure && !unconfirmed) release(token);
  }, [failure, unconfirmed, release, token]);

  const details = failure?.error === "checklist_reading_changed" ? failure.details : null;
  const conflict = details && typeof details === "object" && "checklistItemId" in details &&
    "latest" in details && (details.latest === null || typeof details.latest === "string")
    ? { id: details.checklistItemId, latest: details.latest } : null;
  const conflicting = conflict && readings.drafts.find(item => item.checklistItemId === conflict.id && item.expected !== conflict.latest);
  const readingBlocked = readings.drafts.some(item => item.invalid) || Boolean(conflicting) ||
    (readings.owner !== null && readings.owner !== token);

  const dated = whenMode === "date" && date !== today;
  const rows = useMemo(() => reviewSupplies(drafts, dated), [drafts, dated]);
  const invalidQuantity = rows.some(row => row.invalid);
  const zeroedRequired = missingRequired(
    drafts.flatMap(({ item }) => "expectedQtyMilli" in item ? [item] : []),
    rows.map(row => ({ partId: row.partId, actualQtyMilli: row.actualQtyMilli })),
  );
  const dateError = whenMode === "date" && (!isValidLocalDate(date) || date > today)
    ? "Choose a completion date on or before today." : undefined;
  const timeError = whenMode === "date" && precision === "exact" && !isValidLocalTime(time)
    ? "Enter the time, or choose day precision." : undefined;
  const effortError = effort !== "" && (!Number.isInteger(Number(effort)) || Number(effort) < 0 || Number(effort) > 100_000)
    ? "Enter whole minutes between 0 and 100000." : undefined;
  const detailError = dateError ?? timeError ?? effortError;
  const unresolved = rows.filter(row => row.confirmedShort && !row.resolutionIfShort);
  const performerFailure = failure?.error === "completion_visit_changed" || failure?.error === "provider_archived";
  const reviewPerformer = !unconfirmed && (performerFailure ||
    (selectedVisit !== null && (!bookedProvider || !matchesBookedVisit(selectedVisit, bookedVisit))) ||
    (performer.startsWith("provider:") && !providers.some(provider => performer === `provider:${provider.id}`)));
  const blocked = reviewPerformer || Boolean(detailError) || invalidQuantity || unresolved.length > 0;
  const locked = pending || unconfirmed;

  function addSupply(item: CompletionSupply) {
    if (locked || drafts.length >= COMPLETION_MATERIAL_LIMIT || drafts.some(line => line.item.partId === item.partId)) return;
    const draft = addedSupplyDraft(item);
    onEdit();
    newlyAdded.current = item.partId;
    setDrafts(current => current.length >= COMPLETION_MATERIAL_LIMIT || current.some(line => line.item.partId === item.partId)
      ? current : [...current, draft]);
  }

  function removeSupply(partId: string) {
    onEdit();
    setDrafts(current => current.filter(line => line.item.partId !== partId));
  }

  function setQty(partId: string, text: string) {
    setDrafts(current => current.map(draft => draft.item.partId === partId ? changeQuantity(draft, text) : draft));
  }

  function resetStockDecisions() {
    setDrafts(current => current.map(draft => changeQuantity(draft, draft.quantity)));
  }

  function setResolution(partId: string, value: string) {
    onEdit();
    setDrafts(current => current.map(draft => draft.item.partId === partId
      ? { ...draft, resolutionIfShort: value as SupplyDraft["resolutionIfShort"] } : draft));
  }

  function completionInput() {
    const performedByUserId = performer.startsWith("user:") ? performer.slice(5) : null;
    const performedByProviderId = performer.startsWith("provider:") ? performer.slice(9) : null;
    return {
      occurrenceId,
      expectedAccountId: recorderId,
      ...(selectedVisit ? { bookedVisit: selectedVisit } : {}),
      ...(readings.drafts.length ? { readings: readings.drafts.map(submittedReading) } : {}),
      requestId: requestKey,
      completedAt:
        whenMode === "now"
          ? { mode: "now" }
          : {
              mode: "date", date,
              // The server normally uses noon to represent a date. Today it may still be morning.
              time: precision === "exact" ? time : date === today ? "00:00" : undefined,
            },
      completedAtPrecision: whenMode === "now" ? "exact" : precision,
      performedByUserId,
      performedByProviderId,
      notes: notes.trim() === "" ? undefined : notes.trim(),
      effortMinutes: effort.trim() === "" ? null : Number(effort),
      outcome,
      materials: rows.map(submittedSupply),
      ...(replacing && assetName !== null
        ? {
            replacement: {
              reason: replacementReason,
              review: savedProduct?.review,
              cloneConsumables,
              cloneHaLinks,
              newAsset: {
                name: newName.trim() === "" ? undefined : newName.trim(),
                ...replacementDetails(product),
              },
            },
          }
        : {}),
    };
  }

  async function submit() {
    if (sending.current) return;
    if (!unconfirmed) {
      if (blocked || readingBlocked) return;
      submitted.current = completionInput();
    }
    if (!submitted.current || !readings.acquire(token, unconfirmed)) return;
    setConfirmingPrevious(unconfirmed);
    onEdit();
    sending.current = true;
    try {
      await run(submitted.current);
    } finally {
      sending.current = false;
    }
  }

  function reviewReading(item: ReadingDraft) {
    reviewTarget.current = item.input;
    item.reveal();
    onDismiss();
  }

  const performerOptions = [
    ...members.map((member) => ({
      value: `user:${member.id}`,
      label: member.id === viewerId ? `${member.name} (you)` : member.name,
    })),
    ...providers.filter(provider => failure?.error !== "provider_archived" || performer !== `provider:${provider.id}`).map((provider) => ({
      value: `provider:${provider.id}`,
      label: provider.name,
      hint: provider.trade ?? "professional",
    })),
  ];

  const performerName = reviewPerformer ? "Check who did the work" : performerOptions.find((option) => option.value === performer)?.label ??
    (performer === `user:${viewerId}` ? "You" : "Previously selected performer");
  const performerField = (
    <Field label="Who did it" required>
      {({ id, describedBy }) => (
        <Select
          id={id}
          describedBy={describedBy}
          value={reviewPerformer ? "" : performer}
          onValueChange={(value) => {
            if (performerFailure && selectedVisit) setRejectedVisit(selectedVisit);
            setSelectedVisit(null);
            setManualPerformer(value);
            if (performerFailure) clearFailure();
          }}
          options={performerOptions}
        />
      )}
    </Field>
  );
  let when = unconfirmed ? "At time of recording" : "Just now";
  if (whenMode === "date") {
    when = dateError ? "Choose a date" : precision === "month" ? formatMonth(date) : formatDate(date);
    if (!dateError && precision === "exact") when += timeError ? " · Choose a time" : ` at ${time}`;
  }
  const summary = [
    OUTCOMES.find((option) => option.value === outcome)?.label, when, performerName,
    effort !== "" && !effortError && `${effort} min`,
    replacing && assetName && `Replacing ${assetName}`,
  ].filter(Boolean).join(" · ");

  return (
    <Dialog
      open={open}
      returnFocusRef={dialogFocus}
      onOpenAutoFocus={() => { reviewTarget.current = null; }}
      onOpenChange={(next) => {
        if (!next && !pending) onDismiss();
      }}
      hideClose={pending}
      size="lg"
      title="Record work"
      description={<span className="[overflow-wrap:anywhere]">
        {[title, targetLabel ?? assetName, `Due ${formatDate(dueDate)}`].filter(Boolean).join(" · ")}
      </span>}
      footer={
        <>
          <Button variant="ghost" disabled={pending} onClick={() => onFinish(false)}>
            {unconfirmed ? "Discard draft" : "Cancel"}
          </Button>
          <Button
            variant="primary"
            loading={pending}
            disabled={pending || (!unconfirmed && (blocked || readingBlocked))}
            icon={<Check aria-hidden="true" />}
            onClick={submit}
          >
            {unconfirmed ? "Confirm previous submission" : failure?.error === "insufficient_stock" ? "Submit again" : "Record completion"}
          </Button>
        </>
      }
    >
      <fieldset ref={trackFields} disabled={pending} className="flex min-w-0 flex-col gap-4">
        {unconfirmed && (
          <p role="alert" className="rounded-md border border-overdue/45 bg-overdue-soft px-3 py-2 text-sm text-overdue">
            {accountUnavailable ? messageFor(failure) : (
              <>
                {failure.error === "connection_lost" ? "The connection was interrupted." : "The save could not be confirmed."}
                {" "}The work may already be recorded. Confirm the original submission to check.
                {whenMode === "now" && " If it did not arrive, confirming records the work now."}
              </>
            )}
          </p>
        )}
        <p className="text-base font-medium text-ink">{summary}</p>
        {reviewPerformer ? (
          <div className="space-y-2 rounded-lg border border-blocked/45 bg-blocked-soft p-3">
            <p role="alert" className="text-sm text-ink">
              The appointment or provider changed. Choose who actually did the work. Your other details are kept.
            </p>
            {performerField}
          </div>
        ) : !unconfirmed && bookedProvider && bookedVisit && (selectedVisit || performer !== `provider:${bookedProvider.id}`) && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface p-3">
            <p aria-live="polite" className="min-w-0 flex-1 basis-40 text-sm text-ink-2 [overflow-wrap:anywhere]">
              {selectedVisit ? "Work done by " : "Booked with "}<strong className="text-ink">{bookedProvider.name}</strong>
            </p>
            <Button className="h-11" onClick={() => {
              onEdit();
              setSelectedVisit(selectedVisit ? null : bookedVisit);
            }}>
              {selectedVisit ? "Undo choice" : "They did the work"}
            </Button>
          </div>
        )}
        {outcome === "partial" && (
          <p className="text-sm text-ink-2">Recording partial work closes this task. To keep it open, cancel and postpone it or mark it as waiting.</p>
        )}
        {unresolved.length > 0 ? (
          <div role="alert" className="rounded-lg border border-blocked/45 bg-blocked-soft px-3 py-3">
            <p className="flex items-center gap-2 text-sm font-medium text-blocked">
              <PackageX aria-hidden="true" className="size-4" />
              Not enough stock for {unresolved.length}{" "}
              {unresolved.length === 1 ? "part" : "parts"}
            </p>
            <p className="mt-1 text-sm text-ink-2">
              Review the quantities and choose how to handle any shortfall before submitting again.
            </p>
          </div>
        ) : null}

        {readings.owner !== null && readings.owner !== token && (
          <p role="status">Finish the pending task change before recording the work.</p>
        )}
        {readings.drafts.length > 0 && (
          <section aria-label="Checklist readings" className="space-y-2">
            <h3 className="font-semibold text-ink">Checklist readings</h3>
            <p className="text-sm text-ink-2">These readings are saved with the work. Checkboxes keep their recorded state.</p>
            <ul className="space-y-2">
              {readings.drafts.map(item => (
                <li key={item.checklistItemId} className="rounded-md border border-line p-2 text-sm">
                  <span className="font-medium">{item.label}</span>{" · "}
                  {item.invalid ? (item.kind === "number" ? "Enter a valid number." : "Use 500 characters or fewer.")
                    : item.raw.trim() === "" ? "Clear saved reading" : [item.raw, item.unit].filter(Boolean).join(" ")}
                  {!unconfirmed && <Button variant="ghost" size="sm" onClick={() => reviewReading(item)}>
                    Review {item.label}
                  </Button>}
                  {conflicting === item && conflict && (
                    <div role="alert" className="mt-1">
                      This reading changed since you opened the task.
                      <p>Previously saved · {item.expected ?? "No reading"}</p>
                      <p>Currently saved · {conflict.latest ?? "No reading"}</p>
                      <div className="flex flex-wrap gap-2">
                        <Button size="sm" onClick={() => readings.update(item.checklistItemId, { ...item, expected: conflict.latest })}>Keep my reading</Button>
                        <Button size="sm" variant="secondary" onClick={() => readings.update(item.checklistItemId, {
                          ...item, expected: conflict.latest, raw: conflict.latest ?? "", invalid: false,
                        })}>Use saved reading</Button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {rows.length > 0 ? (
          <fieldset disabled={locked} className="flex min-w-0 flex-col gap-3">
            <legend className="text-sm font-semibold text-ink">Materials used</legend>
            <p className="text-sm text-ink-3">
              Review the quantities that will be deducted.
              {rows.some(({ item }) => "isRequired" in item && !item.isRequired) && " Optional supplies start at zero."}
              {dated && " We’ll check stock for the work date when you save."}
            </p>
            <ul className="flex flex-col gap-3">
              {rows.map((row) => {
                const line = row.item;
                const planned = "expectedQtyMilli" in line;
                const errorId = row.invalid ? `${detailsId}-used-${row.partId}-error` : undefined;
                const suggestion = planned && !line.isRequired ? formatQty(line.expectedQtyMilli, row.unit) : null;
                return (
                  <li
                    key={row.partId}
                    className="rounded-md border border-line bg-surface-2 px-3 py-3"
                  >
                    <div className="flex flex-wrap items-end justify-between gap-3">
                      <div className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere]">
                        <p className="text-sm font-medium text-ink">{row.partName}</p>
                        {line.spec && <p className="text-xs text-ink-2">{line.spec}</p>}
                        <p className="text-xs text-ink-3">
                          {planned ? `${describeSource(line.source)} · ${line.isRequired ? "expected" : "optional"} ${formatQty(line.expectedQtyMilli, line.unit)}`
                            : "Added for this work only"}
                        </p>
                        {row.balanceKnown && <p className="text-xs text-ink-2">
                          {row.lotLabel && `Batch ${row.lotLabel} · `}{formatQty(row.availableMilli, row.unit)} in stock
                        </p>}
                      </div>
                      <label className="flex items-center gap-2 text-xs text-ink-2">
                        <span>Used</span>
                        <Input
                          type="number"
                          min={0}
                          step={qtyStep(line.trackingMode)}
                          inputMode={line.trackingMode === "discrete" ? "numeric" : "decimal"}
                          inputSize="lg"
                          className="w-24"
                          ref={input => {
                            if (input && newlyAdded.current === row.partId) {
                              newlyAdded.current = null;
                              input.closest("li")?.scrollIntoView({ block: "nearest" });
                              if (row.quantity === "") input.focus();
                            }
                          }}
                          value={row.quantity}
                          aria-label={`Quantity of ${row.partName} used, in ${row.unit}`}
                          aria-invalid={row.invalid || undefined}
                          aria-describedby={errorId}
                          aria-errormessage={errorId}
                          onChange={(event) => setQty(row.partId, event.target.value)}
                        />
                        <span>{row.unit}</span>
                      </label>
                    </div>

                    {planned && suggestion && (
                      <Button size="sm" className="mt-2 min-h-11 md:min-h-8"
                        aria-label={`Use ${row.actualQtyMilli === line.expectedQtyMilli ? "none" : suggestion} of ${row.partName}`}
                        onClick={() => {
                          onEdit();
                          setQty(row.partId, row.actualQtyMilli === line.expectedQtyMilli ? "0" : String(line.expectedQtyMilli / 1000));
                        }}>
                        Use {row.actualQtyMilli === line.expectedQtyMilli ? "none" : suggestion}
                      </Button>
                    )}
                    {!planned && <Button variant="ghost" size="sm" className="mt-1 min-h-11 md:min-h-8"
                      aria-label={`Remove ${row.partName}`} onClick={() => removeSupply(row.partId)}>Remove</Button>}
                    {row.invalid ? (
                      <p
                        role="alert" id={errorId}
                        className="mt-2 flex items-start gap-1.5 text-xs font-medium leading-5 text-overdue"
                      >
                        <span aria-hidden="true">&#9650;</span>
                        <span>
                          Type how much was used{planned ? ", or 0 if none was." : ", or remove this supply."}{" "}
                          {line.trackingMode === "discrete" ? "Use whole units." : "Use up to three decimal places."}
                        </span>
                      </p>
                    ) : null}

                    {row.isShort ? (
                      <div className="mt-3 border-t border-line pt-3">
                        <p className="flex items-center gap-2 text-sm text-blocked">
                          <AlertTriangle aria-hidden="true" className="size-4" />
                          Stock says {formatQty(row.availableMilli, row.unit)}, you used{" "}
                          {formatQty(row.actualQtyMilli, row.unit)}.
                        </p>
                        <div className="mt-2">
                          <RadioGroup
                            name={`${detailsId}-short-${row.partId}`}
                            ariaLabel={`What to do about the ${row.partName} shortfall`}
                            disabled={locked}
                            value={row.resolutionIfShort ?? ""}
                            onValueChange={(value) => setResolution(row.partId, value)}
                            options={SHORT_OPTIONS.map((option) => ({
                              value: option.value,
                              label: option.label,
                              hint: option.hint,
                            }))}
                          />
                        </div>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {!resolutionsComplete(rows) && unresolved.length === 0 && !invalidQuantity ? (
              <p className="text-sm text-ink-3">
                Some supplies look short. You can submit to check the latest stock before choosing.
              </p>
            ) : null}
            {/* A warning, never a block: "we expected to use one, we did not" is a real answer,
                and §5.3 leaves the judgement with the person who was standing there. */}
            {zeroedRequired.length > 0 && !invalidQuantity ? (
              <p className="flex items-start gap-2 text-sm text-ink-2">
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-blocked" />
                <span>
                  {zeroedRequired.map((entry) => entry.partName).join(", ")}{" "}
                  {zeroedRequired.length === 1 ? "is" : "are"} listed as required for this task and
                  set to zero. That is fine if none was used — the completion will simply say so.
                </span>
              </p>
            ) : null}
          </fieldset>
        ) : null}

        {!locked && <CompletionSupplyPicker occurrenceId={occurrenceId} expectedAccountId={recorderId}
          added={new Set(rows.map(row => row.partId))} dated={dated} onAdd={addSupply} />}

        <Button type="button" variant="secondary" aria-expanded={detailsOpen} aria-controls={detailsId}
          className="self-start" onClick={() => setDetailsOpen(!detailsOpen)}
          iconTrailing={<ChevronDown aria-hidden="true" className={detailsOpen ? "size-4 rotate-180" : "size-4"} />}>
          {unconfirmed ? "Review submitted details" : "Change details or add notes"}
        </Button>
        {!detailsOpen && detailError && (
          <p role="alert" className="text-sm text-overdue">{detailError} Select “Change details or add notes” to correct it.</p>
        )}
        <fieldset id={detailsId} hidden={!detailsOpen} disabled={unconfirmed} className="min-w-0">
          <div className="flex flex-col gap-4">
            <fieldset className="flex flex-col gap-3">
              <legend className="text-sm font-semibold text-ink">When was it done?</legend>
              <RadioGroup
                ariaLabel="When was it done"
                orientation="horizontal"
                value={whenMode}
                onValueChange={(value) => {
                  onEdit();
                  resetStockDecisions();
                  setWhenMode(value as typeof whenMode);
                }}
                options={[
                  { value: "now", label: "Just now" },
                  { value: "date", label: "On an earlier date" },
                ]}
              />
              {whenMode === "date" ? (
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field label="Date" required error={dateError}>
                    {({ id, describedBy, invalid, errorId }) => (
                      <Input
                        id={id}
                        type="date"
                        value={date}
                        max={today}
                        aria-invalid={invalid}
                        aria-errormessage={errorId}
                        aria-describedby={describedBy}
                        onChange={(event) => { resetStockDecisions(); setDate(event.target.value); }}
                      />
                    )}
                  </Field>
                  {precision === "exact" && <Field label="Time" required error={timeError}>
                    {({ id, describedBy, invalid, errorId }) => (
                      <Input
                        id={id}
                        type="time"
                        aria-invalid={invalid}
                        aria-errormessage={errorId}
                        value={time}
                        aria-describedby={describedBy}
                        onChange={(event) => setTime(event.target.value)}
                      />
                    )}
                  </Field>}
                  <Field
                    label="How sure are you?"
                    help="Recorded with the completion, so the history does not overstate what is known."
                  >
                    {({ id, describedBy }) => (
                      <Select
                        id={id}
                        describedBy={describedBy}
                        value={precision}
                        onValueChange={(value) => setPrecision(value as typeof precision)}
                        options={[
                          { value: "exact", label: "Exact date and time" },
                          { value: "day", label: "That day" },
                          { value: "month", label: "Sometime that month" },
                        ]}
                      />
                    )}
                  </Field>
                </div>
              ) : null}
            </fieldset>

            <div className="grid gap-3 sm:grid-cols-2">
              {!reviewPerformer && performerField}
              <Field label="How long did it take" error={effortError}
                help={estimatedMinutes === null ? "Minutes, if known." : `Planned estimate: ${estimatedMinutes} min. Enter actual minutes only if known.`}>
                {({ id, describedBy, invalid, errorId }) => (
                  <Input
                    id={id}
                    type="number"
                    min={0}
                    max={100_000}
                    step={1}
                    aria-invalid={invalid}
                    aria-errormessage={errorId}
                    inputMode="numeric"
                    value={effort}
                    aria-describedby={describedBy}
                    onChange={(event) => setEffort(event.target.value)}
                  />
                )}
              </Field>
            </div>

            <Field label="How did it go">
              {({ id, describedBy }) => (
                <Select
                  id={id}
                  describedBy={describedBy}
                  value={outcome}
                  onValueChange={(value) => setOutcome(value as typeof outcome)}
                  options={OUTCOMES}
                />
              )}
            </Field>

            <Field label="Notes">
              {({ id, describedBy }) => (
                <Textarea
                  id={id}
                  rows={3}
                  value={notes}
                  aria-describedby={describedBy}
                  maxLength={4000}
                  placeholder="What did you notice?"
                  onChange={(event) => setNotes(event.target.value)}
                />
              )}
            </Field>
          </div>
        </fieldset>

        {assetName !== null && (isConditionTask || detailsOpen || replacing) ? (
          <fieldset disabled={unconfirmed} className="flex flex-col gap-3 border-t border-line pt-4">
            <legend className="text-sm font-semibold text-ink">
              {isConditionTask ? "Was the unit replaced?" : "Equipment replacement"}
            </legend>
            <Checkbox
              checked={replacing}
              onCheckedChange={(value) => {
                onEdit();
                if (failure?.error === "completion_replacement_changed") clearFailure();
                setReplacing(value === true);
              }}
              label={`This completion replaced ${assetName}`}
              hint={isConditionTask
                ? "Leave unchecked for a battery change. Check only if you replaced the entire unit. Its plans move to the new unit."
                : "Creates a new unit. Plans move to it and service history stays on the old unit."}
            />
            {replacing ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Why was it replaced" required>
                  {({ id, describedBy }) => (
                    <Select
                      id={id}
                      describedBy={describedBy}
                      value={replacementReason}
                      onValueChange={(value) => setReplacementReason(value as ReplacementReason)}
                      options={REPLACEMENT_REASONS}
                    />
                  )}
                </Field>
                <Field label="New unit name" help={`Defaults to “${assetName}” if left empty.`}>
                  {({ id, describedBy }) => (
                    <Input
                      id={id}
                      value={newName}
                      maxLength={200}
                      aria-describedby={describedBy}
                      onChange={(event) => setNewName(event.target.value)}
                    />
                  )}
                </Field>
                <ReplacementProduct previous={savedProduct} value={product} limit={200}
                  onChange={next => { onEdit(); setProduct(next); }} />
                <div className="flex flex-col gap-2 sm:col-span-2">
                  <Checkbox
                    checked={cloneConsumables}
                    onCheckedChange={(value) => {
                      onEdit();
                      setCloneConsumables(value === true);
                    }}
                    label="Copy what the old unit consumes"
                    hint="Filters, batteries and the like, so the next task pre-fills correctly."
                  />
                  <Checkbox
                    checked={cloneHaLinks}
                    onCheckedChange={(value) => {
                      onEdit();
                      setCloneHaLinks(value === true);
                    }}
                    label="Copy the Home Assistant links"
                    hint="Only correct when the new unit is the same physical registry entry. Otherwise re-link it afterwards."
                  />
                </div>
              </div>
            ) : null}
          </fieldset>
        ) : null}

        {failure !== null && !unconfirmed && !performerFailure && failure.error !== "insufficient_stock" && failure.error !== "checklist_reading_changed" ? (
          <p role="alert" className="rounded-md border border-overdue/45 bg-overdue-soft px-3 py-2 text-sm text-overdue">
            {failure.error === "completion_replacement_changed"
              ? "The original equipment changed. Nothing was saved. Reload the task and check the unit before recording a replacement."
              : messageFor(failure)}
          </p>
        ) : null}

        {!reviewPerformer && performer !== `user:${viewerId}` && (
          <p className="text-xs text-ink-3">You are recording this work on behalf of {performerName}.</p>
        )}
      </fieldset>
    </Dialog>
  );
}
