"use client";
/**
 * Calling a maintenance server action from a client component.
 *
 * `action()` never throws across the wire: it returns `{ ok: false, error, details }`. This hook
 * keeps that shape instead of flattening it, because the error *code* is what several dialogs
 * branch on — `insufficient_stock` has to reach the completion form with its lines (§5.3), and
 * `successor_touched` has to reach the void dialog with what is blocking it.
 */
import { useCallback, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { savingEditor } from "@/features/forms/unsaved";
import { dismissToast, toast } from "@/ui";

/**
 * The shape `action()` returns. Declared here rather than type-imported from
 * `@/server/api/action`, which is `server-only`: a type import is erased, but keeping the client
 * bundle's import graph free of server modules is one less thing to get wrong later.
 */
export type ActionResult<O> =
  | { ok: true; data: O }
  | { ok: false; error: string; details?: unknown };

export interface ActionFailure {
  error: string;
  details?: unknown;
}

export interface UseActionOptions {
  /** Shown as a success toast. Omit for actions whose result is visible on the page. */
  success?: string;
  /** The calling form displays every failure beside its recovery controls. */
  inlineErrors?: boolean;
  /** Refresh the route's server components after a success. Default `true`. */
  refresh?: boolean;
  /** Called on success, before the refresh. */
  onDone?: () => void;
  /** Return true when the editor has shown this conflict beside the affected field. */
  reviewFailure?: (failure: ActionFailure) => boolean;
}

export interface UseActionState<I, O> {
  run: (input: I) => Promise<O | null>;
  pending: boolean;
  failure: ActionFailure | null;
  clearFailure: () => void;
  /**
   * The idempotency / request key for the submit being prepared right now. Pass it into the
   * action's `idempotencyKey` (or `requestId`) and read it at submit time, never earlier: it
   * covers one submit and the retries of that submit, and is replaced after a success.
   */
  requestKey: string;
}

/** Human wording for the error codes these screens can actually produce. */
export const ERROR_MESSAGES: Record<string, string> = {
  reference_file_unavailable: "A referenced file is no longer available. Choose another file or remove that file from the reference.",
  reference_page_unavailable: "Only a PDF can supply a page number.",
  page_range: "Check the page range. The last page cannot come before the first.",
  equipment_note_target: "Choose a unit or type a model name for each equipment note.",
  completion_request_mismatch: "This confirmation belongs to another task or account. Reopen this task before recording work.",
  completion_account_changed: "The signed-in account changed. Sign back into the account that started this record, then retry.",
  completion_supply_changed: "A supply changed or was archived. Review the current supply and quantity before recording work.",
  equipment_unavailable: "This equipment is unavailable for new work. Choose another target.",
  procedure_equipment_unavailable: "This equipment is no longer available for new instructions.",
  booking_mismatch: "This booking no longer belongs to this task. Reload before trying again.",
  booking_changed: "This booking changed while you were editing. Loading the latest booking replaces your draft fields.",
  provider_archived: "This provider is archived. Restore them in Providers or choose another.",
  booking_date_required: "Choose an appointment date before setting times.",
  booking_start_required: "Set the start time before the end time.",
  booking_time_range: "The end time must be after the start time.",
  connection_lost: "The connection was interrupted. Your edits are kept; retry to confirm the save.",
  unauthorized: "Your session has expired. Sign in again.",
  invalid_request: "Something in the form is not valid.",
  not_found: "That record no longer exists.",
  occurrence_not_open: "This task is no longer open — someone may have just closed it.",
  already_closed: "This task was already closed.",
  already_blocked: "This task is already blocked.",
  not_blocked: "This task is not blocked.",
  already_booked: "This task already has a booking.",
  already_voided: "That completion has already been voided.",
  void_request_mismatch: "This confirmation belongs to a different request. Reload the task and review the receipt.",
  completion_task_mismatch: "This receipt belongs to a different task. Open the correct task from History.",
  schedule_changed: "The schedule changed. Reload the task to review the current plan.",
  successor_touched: "The follow-up already has activity. Review it before changing this task.",
  not_reopenable: "This task can no longer be reopened.",
  replacement_recorded: "This completion records an equipment replacement and cannot be voided.",
  reopen_window_expired: "This was closed too long ago to reopen.",
  occurrence_due_date_changed: "The due date changed. Review the current date before moving it.",
  snooze_before_due: "Choose a date after the first scheduled reminder.",
  snooze_in_past: "Choose a future reminder day.",
  snooze_date_required: "Choose a reminder date.",
  postpone_in_past: "A postpone cannot move the due date backwards.",
  postpone_too_far: "That is further than a postpone may reach from the original due date.",
  not_a_recipient: "This task is assigned to someone else, so you have no reminder to snooze.",
  recipient_not_active: "There is no active reminder to snooze.",
  insufficient_stock: "There is not enough of one or more parts in stock.",
  checklist_photo_required: "Choose an image attached to this task before checking the item.",
  checklist_photo_changed: "The photo or check changed. Review the saved check before trying again.",
  photo_account_changed: "Sign back into the account that opened this task to update this check.",
  progress_account_changed: "Sign back into the account that opened this task to save your progress.",
  checklist_reading_changed: "A reading has changed. Check the latest value before saving.",
  no_draft: "There is no draft to work with.",
  version_changed: "This procedure changed after you opened it. Reload to get the latest version.",
  no_steps: "Add at least one step before saving.",
  whole_property_unavailable: "The whole property could not be identified. Choose a specific place for this work.",
  plan_material_unit_changed: "A supply changed. Review it before using the saved amount.",
  plan_materials_changed: "Someone changed the supplies. Reopen this record to review the saved amounts.",
  qty_not_whole_unit: "Check the amounts. Supplies counted in whole units need a whole number.",
  duplicate_material: "Include each supply once and adjust its amount on that line.",
  plan_material_account_changed: "Sign back into the account that chose these supplies, then save again.",
  plan_cancelled: "This plan has been cancelled.",
  no_install_date: "An exact installation day is not recorded for this equipment. Choose another starting point.",
  install_date_changed: "The recorded installation day changed. Reopen the plan to use the saved date or choose another starting point.",
  internal: "The server could not confirm the change. Your edits are kept; try again.",
};

export function messageFor(failure: ActionFailure): string {
  return ERROR_MESSAGES[failure.error] ?? `The action failed (${failure.error}).`;
}

export function useAction<I, O>(
  fn: (input: I) => Promise<ActionResult<O>>,
  options: UseActionOptions = {},
): UseActionState<I, O> {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ActionFailure | null>(null);
  const errorToast = useRef<string | null>(null);
  const [requestKey, setRequestKey] = useState(newRequestKey);

  const run = useCallback(
    async (input: I): Promise<O | null> => {
      const editorSaved = savingEditor();
      if (errorToast.current) {
        dismissToast(errorToast.current);
        errorToast.current = null;
      }
      setBusy(true);
      setFailure(null);
      try {
        const result = await fn(input);
        if (!result.ok) {
          setFailure({ error: result.error, details: result.details });
          if (options.reviewFailure?.(result)) return null;
          // These recoverable conflicts have an inline review that must remain visible.
          if (!options.inlineErrors && result.error !== "insufficient_stock" && result.error !== "occurrence_due_date_changed" && result.error !== "booking_changed") {
            errorToast.current = toast({ title: messageFor({ error: result.error }), tone: "error", duration: 0 });
          }
          return null;
        }
        // A refusal deliberately keeps the key — the mutation may have committed with the response
        // lost, and the resubmit must replay rather than write again (§5.1). A success is the one
        // point where the key has finished its job, so the *next* submit from a form that is still
        // mounted is a real second write instead of a replay of this one.
        editorSaved();
        setRequestKey(newRequestKey());
        if (options.success !== undefined) {
          toast({ title: options.success, tone: "success" });
        }
        options.onDone?.();
        if (options.refresh !== false) startTransition(() => router.refresh());
        return result.data;
      } catch {
        setFailure({error:"connection_lost"});
        if (!options.inlineErrors) errorToast.current = toast({title:ERROR_MESSAGES.connection_lost!,tone:"error",duration:0});
        return null;
      } finally {
        setBusy(false);
      }
    },
    [fn, options, router],
  );

  return {
    run,
    pending: busy || pending,
    failure,
    clearFailure: useCallback(() => setFailure(null), []),
    requestKey,
  };
}

/** One idempotency / request key. `useAction` owns one and rotates it; see `requestKey`. */
export function newRequestKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
