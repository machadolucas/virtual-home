"use client";
/**
 * Working through the frozen procedure, one step at a time.
 *
 * The instructions shown are the occurrence's **frozen** `procedure_version` — not the procedure's
 * current version — so editing a procedure never changes the steps under somebody who is halfway
 * through the job.
 *
 * Progress is persisted per step and per checklist item (`occurrence_progress_item`), so the phone
 * locking itself, a navigation, or a server restart all resume at the first unfinished step.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { updateProcedureCounts } from "./ProcedureResume";
import { Check, ChevronDown, SkipForward, TriangleAlert } from "lucide-react";
import { Badge, Button, Checkbox, Field, Input, Panel, ProgressBar, Spinner, cn } from "@/ui";
import { setChecklistProgress, setStepProgress } from "@/server/actions/maintenance/progress";
import { useAction, type ActionFailure } from "./useAction";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { ChecklistPhoto } from "./ChecklistPhoto";
import { useTaskPhotos, type CheckProgress } from "./TaskPhotoCatalog";
import { needsReview, submittedReading, useTaskReadings } from "./TaskReadings";
import { formatMinutes } from "./dueDate";
import {
  procedureContinuation,
  indexProgress,
  isSettled,
  summariseProgress,
  type ChecklistValue,
  type ProgressLike,
} from "./progress";

export interface RunnerChecklistItem {
  id: string;
  text: string;
  requiresValue: "number" | "text" | "photo" | null;
  unit: string | null;
}

export interface RunnerStep {
  id: string;
  seq: number;
  title: string;
  bodyMd: string | null;
  expectedMinutes: number | null;
  isOptional: boolean;
  warning: string | null;
  checklist: RunnerChecklistItem[];
}

export interface ProcedureRunnerProps {
  occurrenceId: string;
  procedureTitle: string;
  version: number;
  versionStatus: "draft" | "published" | "superseded";
  prerequisites: string | null;
  safetyNotes: string | null;
  steps: readonly RunnerStep[];
  looseChecklist: readonly RunnerChecklistItem[];
  tools: readonly { id: string; name: string; isRequired: boolean; notes: string | null }[];
  progress: readonly SavedProgress[];
  /** Closed tasks show the same instructions, read-only, with what was recorded. */
  readOnly: boolean;
}

type SavedProgress = CheckProgress;

export function ProcedureRunner({
  occurrenceId,
  procedureTitle,
  version,
  versionStatus,
  prerequisites,
  safetyNotes,
  steps,
  looseChecklist,
  tools,
  progress,
  readOnly,
}: ProcedureRunnerProps) {
  const [updates, setUpdates] = useState<Map<string, SavedProgress>>(() => new Map());
  const currentProgress = useMemo(() => {
    const rows = new Map(progress.map((row) => [row.id, row]));
    for (const [id, row] of updates) {
      const current = rows.get(id);
      if (!current || row.changedAtMs > current.changedAtMs) rows.set(id, row);
    }
    return [...rows.values()];
  }, [progress, updates]);
  const byCheck = new Map(currentProgress.filter(row => row.itemKind === "checklist").map(row => [row.checklistItemId, row]));
  const index = indexProgress(currentProgress);
  const continuation = useMemo(() => procedureContinuation(steps, [
    ...steps.flatMap(step => step.checklist.map(item => ({ ...item, stepId: step.id }))),
    ...looseChecklist.map(item => ({ ...item, stepId: null })),
  ], currentProgress), [steps, looseChecklist, currentProgress]);
  const resumeAt = continuation.nextStep;
  const summary = summariseProgress(steps, looseChecklist, currentProgress);
  const [openStepId, setOpenStepId] = useState<string | null>(resumeAt ?? steps[0]?.id ?? null);
  const [stepOperation, setStepOperation] = useState<string | null>(null);
  const readings = useTaskReadings();
  const { accountId } = useTaskPhotos();
  const stepToken = useRef(Symbol());
  const stepNavigation = useRef(0);
  const stepButtons = useRef(new Map<string, HTMLButtonElement>());
  const instructionBody = useRef<HTMLDivElement>(null);
  const active = useRecordActivity();
  const view = useSearchParams().get("view");
  const resume = active && !readOnly && view === "instructions";
  const [destination, setDestination] = useState<{ stepId: string | null; checkId: string | null } | null>(null);
  // Capture the destination only on entry. Later saves and refreshes must not steal focus
  // from a member who has moved on or deliberately opened another step.
  if (resume && !destination) {
    const draft = readings.drafts.find(item => item.invalid || needsReview(item)) ?? readings.drafts[0];
    const review = draft ? { stepId: draft.stepId, checkId: draft.checklistItemId }
      : resumeAt ? null : continuation.review;
    const stepId = review ? review.stepId : resumeAt ?? steps[0]?.id ?? null;
    setDestination({ stepId, checkId: review?.checkId ?? null });
    setOpenStepId(stepId);
  } else if (!resume && destination) setDestination(null);

  useLayoutEffect(() => {
    if (!destination) return;
    const body = instructionBody.current;
    const scroller = body?.closest<HTMLElement>("[data-page-scroll]");
    if (!body || !scroller) return;
    const check = destination.checkId && body.querySelector<HTMLElement>(
      `[data-procedure-check="${CSS.escape(destination.checkId)}"]`,
    );
    const target = check || (destination.stepId && stepButtons.current.get(destination.stepId)) || body;
    target.focus({ preventScroll: true });
    scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16;
  }, [destination]);

  useEffect(() => {
    if (!readOnly && updates.size > 0) updateProcedureCounts(occurrenceId, continuation.counts);
  }, [occurrenceId, readOnly, updates, continuation]);

  function showSavedProgress(row: SavedProgress) {
    setUpdates((previous) => new Map(previous).set(row.id, row));
  }

  function reviewFailure(failure: ActionFailure) {
    if (failure.error !== "checklist_reading_changed") return false;
    const details = failure.details as { progress?: SavedProgress; latest?: unknown } | undefined;
    const row = details?.progress;
    if (row?.itemKind !== "checklist" || !details || (details.latest !== null && typeof details.latest !== "string")) return false;
    const draft = readings.drafts.find(item => item.checklistItemId === row.checklistItemId && row.stepId === item.stepId);
    if (!draft) return false;
    showSavedProgress(row);
    readings.update(draft.checklistItemId, { ...draft, conflict: { latest: details.latest } });
    if (draft.input.getClientRects().length) draft.input.focus();
    return true;
  }

  const stepAction = useAction(setStepProgress, { refresh: false, reviewFailure });
  const checkAction = useAction(setChecklistProgress, { refresh: false, reviewFailure });

  async function saveChecklist(itemId: string, stepId: string | null, change: ChecklistChange) {
    const saved = await checkAction.run({ occurrenceId, expectedAccountId: accountId, checklistItemId: itemId, stepId, ...change });
    if (saved) showSavedProgress(saved);
    return saved !== null;
  }

  async function saveStep(
    button: HTMLButtonElement,
    stepId: string,
    operation: "done" | "skipped",
    current: ProgressLike["state"] | undefined,
    nextStepId: string | undefined,
  ) {
    const drafts = readings.drafts.filter(item => item.stepId === stepId);
    const blocked = drafts.find(item => item.invalid || needsReview(item));
    if (blocked) {
      blocked.input.focus();
      blocked.input.reportValidity();
      return;
    }
    if (!readings.acquire(stepToken.current)) return;
    setStepOperation(`${operation}:${stepId}`);
    const navigation = stepNavigation.current;
    const state = current === operation ? "todo" : operation;
    const result = await stepAction.run({
      occurrenceId, expectedAccountId: accountId, stepId, state, readings: drafts.map(submittedReading),
    });
    readings.release(stepToken.current);
    setStepOperation(null);
    if (!result) return;
    showSavedProgress(result);
    for (const row of result.readings) showSavedProgress(row);
    for (const draft of drafts) readings.update(draft.checklistItemId, null);

    // A later expansion choice or a closed record takes precedence over auto-advance.
    if (
      state === "todo" ||
      !nextStepId ||
      navigation !== stepNavigation.current ||
      !button.getClientRects().length
    ) return;
    const focused = document.activeElement;
    if (focused && focused !== button && button.closest("li")?.contains(focused)) return;
    if (focused === button) stepButtons.current.get(nextStepId)?.focus();
    setOpenStepId(nextStepId);
  }

  return (
    <Panel
      title="Instructions"
      subtitle={`${procedureTitle} · version ${version}${versionStatus === "superseded" ? " (the version this task was created with)" : ""}`}
      actions={
        steps.length > 0 ? (
          <span className="vh-tnum text-xs text-ink-3">
            {summary.settled} of {summary.total} steps
          </span>
        ) : null
      }
    >
      <div ref={instructionBody} tabIndex={-1} className="flex flex-col gap-4">
        {steps.length > 0 ? (
          <ProgressBar
            label="Procedure progress"
            value={summary.settled}
            max={summary.total}
            valueText={`${summary.settled} of ${summary.total} steps`}
          />
        ) : null}

        {safetyNotes !== null && safetyNotes.trim() !== "" ? (
          <div className="rounded-md border border-overdue/45 bg-overdue-soft px-3 py-2">
            <p className="flex items-center gap-2 text-sm font-medium text-overdue">
              <TriangleAlert aria-hidden="true" className="size-4" />
              Safety
            </p>
            <p className="mt-1 whitespace-pre-wrap text-sm text-ink">{safetyNotes}</p>
          </div>
        ) : null}

        {prerequisites !== null && prerequisites.trim() !== "" ? (
          <section>
            <h3 className="text-sm font-semibold text-ink">Before you start</h3>
            <p className="mt-1 whitespace-pre-wrap text-sm text-ink-2">{prerequisites}</p>
          </section>
        ) : null}

        {tools.length > 0 ? (
          <section>
            <h3 className="text-sm font-semibold text-ink">Tools</h3>
            <ul className="mt-1 flex flex-wrap gap-1.5">
              {tools.map((tool) => (
                <li key={tool.id}>
                  <Badge tone={tool.isRequired ? "neutral" : "accent"} icon={null} size="sm">
                    {tool.name}
                    {tool.isRequired ? "" : " (optional)"}
                  </Badge>
                  {tool.notes ? <span className="ms-2 whitespace-pre-wrap text-xs text-ink-2">{tool.notes}</span> : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {steps.length === 0 ? (
          <p className="text-sm text-ink-3">
            This procedure version has no steps recorded. There is nothing to work through — the
            completion form still records what was done.
          </p>
        ) : (
          <ol data-hold-refresh-on-focus="" className="flex flex-col gap-2">
            {steps.map((step, position) => {
              const state = index.stepState.get(step.id);
              const settled = isSettled(state);
              const isOpen = openStepId === step.id;
              const drafts = readings.drafts.filter(item => item.stepId === step.id);
              return (
                <li
                  key={step.id}
                  className={cn(
                    "rounded-md border bg-surface-2",
                    settled ? "border-line" : "border-line-strong",
                    isOpen && "bg-surface",
                  )}
                >
                  <button
                    ref={(button) => {
                      if (button) stepButtons.current.set(step.id, button);
                      else stepButtons.current.delete(step.id);
                    }}
                    type="button"
                    aria-expanded={isOpen}
                    className="flex w-full items-start gap-3 px-3 py-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    onClick={() => {
                      stepNavigation.current += 1;
                      setOpenStepId(isOpen ? null : step.id);
                    }}
                  >
                    <span
                      className={cn(
                        "vh-tnum mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-sm border text-xs font-medium",
                        settled
                          ? "border-ok/45 bg-ok-soft text-ok"
                          : "border-line-strong bg-surface text-ink-2",
                      )}
                      aria-hidden="true"
                    >
                      {state === "done" ? "✓" : state === "skipped" ? "–" : position + 1}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-ink">{step.title}</span>
                      <span className="mt-0.5 block text-xs text-ink-3">
                        {[
                          state === "done"
                            ? "Done"
                            : state === "skipped"
                              ? "Skipped"
                              : resumeAt === step.id
                                ? "Next"
                                : null,
                          formatMinutes(step.expectedMinutes),
                          step.isOptional ? "optional" : null,
                          step.checklist.length > 0
                            ? `${step.checklist.length} ${step.checklist.length === 1 ? "check" : "checks"}`
                            : null,
                          drafts.length ? (drafts.some(item => item.invalid || needsReview(item))
                            ? "Review reading" : "Unsaved reading") : null,
                        ]
                          .filter((piece): piece is string => piece !== null)
                          .join(" · ")}
                      </span>
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className={cn("mt-1 size-4 shrink-0 text-ink-3", isOpen && "rotate-180")}
                    />
                  </button>

                  <div hidden={!isOpen} className="border-t border-line px-3 py-3">
                    {step.warning !== null && step.warning.trim() !== "" ? (
                      <p className="mb-3 flex items-start gap-2 rounded-md border border-due/45 bg-due-soft px-2.5 py-2 text-sm text-due">
                        <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                        <span className="text-ink">{step.warning}</span>
                      </p>
                    ) : null}
                    {step.bodyMd !== null && step.bodyMd.trim() !== "" ? (
                      <p className="whitespace-pre-wrap text-sm leading-6 text-ink-2">
                        {step.bodyMd}
                      </p>
                    ) : null}

                    {step.checklist.length > 0 ? (
                      <ul className="mt-3 flex flex-col gap-2">
                        {step.checklist.map((item) => item.requiresValue === "photo" ? (
                          <ChecklistPhoto key={item.id} item={item} stepId={step.id} progress={byCheck.get(item.id)}
                            onSaved={showSavedProgress} readOnly={readOnly} />
                        ) : (
                          <ChecklistRow
                            key={item.id}
                            item={item}
                            stepId={step.id}
                            reveal={() => setOpenStepId(step.id)}
                            state={index.checklistState.get(item.id)}
                            recorded={index.checklistValue.get(item.id)}
                            readOnly={readOnly}
                            onChange={(next) => saveChecklist(item.id, step.id, next)}
                          />
                        ))}
                      </ul>
                    ) : null}

                    {!readOnly && drafts.length > 0 && (
                      <p className="mt-2 text-xs leading-5 text-ink-2">
                        Updating this step also saves its readings. Checkboxes stay as set.
                      </p>
                    )}
                    {readOnly ? null : (
                      <div className="mt-3 flex flex-wrap gap-2">
                        <Button
                          variant={state === "done" ? "secondary" : "primary"}
                          size="sm"
                          aria-busy={stepOperation === `done:${step.id}` || undefined}
                          aria-disabled={readings.owner !== null}
                          icon={stepOperation === `done:${step.id}` ? <Spinner /> : <Check aria-hidden="true" />}
                          onClick={(event) =>
                            void saveStep(event.currentTarget, step.id, "done", state, steps[position + 1]?.id)
                          }
                        >
                          {state === "done" ? "Mark not done" : "Step done"}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-busy={stepOperation === `skipped:${step.id}` || undefined}
                          aria-disabled={readings.owner !== null}
                          icon={stepOperation === `skipped:${step.id}` ? <Spinner /> : <SkipForward aria-hidden="true" />}
                          onClick={(event) =>
                            void saveStep(event.currentTarget, step.id, "skipped", state, steps[position + 1]?.id)
                          }
                        >
                          {state === "skipped" ? "Un-skip" : "Skip this step"}
                        </Button>
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}

        {looseChecklist.length > 0 ? (
          <section>
            <h3 className="text-sm font-semibold text-ink">Final checks</h3>
            <ul className="mt-2 flex flex-col gap-2">
              {looseChecklist.map((item) => item.requiresValue === "photo" ? (
                <ChecklistPhoto key={item.id} item={item} stepId={null} progress={byCheck.get(item.id)}
                  onSaved={showSavedProgress} readOnly={readOnly} />
              ) : (
                <ChecklistRow
                  key={item.id}
                  item={item}
                  stepId={null}
                  reveal={() => {}}
                  state={index.checklistState.get(item.id)}
                  recorded={index.checklistValue.get(item.id)}
                  readOnly={readOnly}
                  onChange={(next) => saveChecklist(item.id, null, next)}
                />
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </Panel>
  );
}

/**
 * What the row asks the server to record.
 *
 * Status and reading updates are independent. Omit an untouched reading so a stale tablet
 * preserves what the server already holds. Explicitly clearing a field sends `null`.
 */
interface ChecklistChange {
  state?: "todo" | "done";
  reading?: ReturnType<typeof submittedReading>;
}

function ChecklistRow({
  item, stepId, reveal,
  state,
  recorded,
  readOnly,
  onChange,
}: {
  item: RunnerChecklistItem;
  stepId: string | null;
  reveal: () => void;
  state: ProgressLike["state"] | undefined;
  /** What is already stored for this item, so the field opens with it rather than empty. */
  recorded: ChecklistValue | undefined;
  readOnly: boolean;
  onChange: (next: ChecklistChange) => Promise<boolean>;
}) {
  const readings = useTaskReadings();
  const draft = readings.drafts.find(entry => entry.checklistItemId === item.id);
  const conflict = draft && needsReview(draft) ? draft.conflict : undefined;
  const scope = useRef<HTMLLIElement>(null);
  const [token] = useState(() => Symbol());
  const numericInput = useRef<HTMLInputElement>(null);
  const hasReading = item.requiresValue === "text" || item.requiresValue === "number";
  const storedValue = item.requiresValue === "number" ? recorded?.valueNumber : recorded?.valueText;
  const stored = storedValue == null ? null : String(storedValue);
  const reading = draft?.raw ?? stored ?? "";
  const pending = readings.owner !== null;
  const done = state === "done";

  useEffect(() => {
    const row = scope.current;
    if (!row) return;
    if (draft) markEditorDirty(row);
    else clearEditorDirty(row);
  }, [draft]);
  useEffect(() => {
    const row = scope.current;
    return () => { if (row) clearEditorDirty(row); };
  }, []);

  const edit = (event: FormEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    if (!scope.current || (item.requiresValue !== "number" && item.requiresValue !== "text")) return;
    // A partial number such as "-" can report an empty value and still be invalid.
    const invalid = input.validity.badInput || (item.requiresValue === "text" && input.value.trim().length > 500);
    readings.update(item.id, !invalid && input.value === (stored ?? "") ? null : {
      checklistItemId: item.id, stepId, label: item.text, unit: item.unit, kind: item.requiresValue,
      raw: input.value, invalid, expected: draft ? draft.expected : stored, conflict, input, scope: scope.current, reveal,
    });
  };

  const submit = async (nextState?: ChecklistChange["state"]) => {
    if (nextState === undefined && !draft) return;
    if ((numericInput.current && !numericInput.current.reportValidity()) || draft?.invalid || conflict) return;
    if (!readings.acquire(token)) return;
    const change: ChecklistChange = nextState === undefined ? {} : { state: nextState };
    if (draft) change.reading = submittedReading(draft);
    try {
      if (await onChange(change)) readings.update(item.id, null);
    } finally {
      readings.release(token);
    }
  };

  return (
    <li
      ref={scope}
      data-procedure-check={item.id}
      tabIndex={-1}
      aria-label={item.text}
      className="flex min-h-11 flex-col gap-2 rounded-md border border-line bg-surface px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
    >
      <Checkbox
        checked={done}
        disabled={readOnly || pending || Boolean(conflict)}
        onCheckedChange={(value) => void submit(value === true ? "done" : "todo")}
        label={item.text}
        hint={
          item.requiresValue === null
            ? undefined
            : `Record a ${item.requiresValue}${item.unit === null ? "" : ` in ${item.unit}`}.`
        }
      />
      {hasReading && !readOnly ? (
        <div className="flex flex-wrap items-center gap-2">
          {item.requiresValue === "number" ? (
            <Field label={`Value${item.unit === null ? "" : ` (${item.unit})`}`} hideLabel>
              {({ id }) => (
                <Input
                  ref={numericInput}
                  id={id}
                  type="number"
                  step="any"
                  inputSize="sm"
                  className="w-28"
                  inputMode="decimal"
                  value={reading}
                  readOnly={pending}
                  aria-label={`${item.text} value${item.unit === null ? "" : ` in ${item.unit}`}`}
                  onInput={edit}
                />
              )}
            </Field>
          ) : (
            <Input
              inputSize="sm"
              className="sm:w-48"
              value={reading}
              readOnly={pending}
              aria-label={`${item.text} note`}
              onInput={edit}
            />
          )}
          <Button size="sm" aria-label={`Save reading for ${item.text}`}
            aria-disabled={pending || !draft || Boolean(conflict)} aria-busy={readings.owner === token || undefined}
            onClick={() => void submit()}>
            Save reading
          </Button>
        </div>
      ) : null}
      {!readOnly && draft?.invalid && (
        <p role="alert" className="w-full text-sm text-overdue">{draft.kind === "number" ? "Enter a valid number." : "Use 500 characters or fewer."}</p>
      )}
      {!readOnly && draft && conflict && (
        <div role="alert" className="w-full space-y-1 rounded-md border border-due/45 bg-due-soft p-2 text-sm text-ink [overflow-wrap:anywhere]">
          <strong>This reading changed. Choose a value before retrying.</strong>
          <p>Currently saved · {conflict.latest ?? "No reading"}</p>
          <p>Your entry · {draft.raw.trim() || "Clear saved reading"}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={pending} onClick={() => {
              readings.update(item.id, { ...draft, expected: conflict.latest, conflict: undefined });
              draft.input.focus();
            }}>Keep my reading</Button>
            <Button size="sm" variant="secondary" disabled={pending} onClick={() => {
              readings.update(item.id, null);
              draft.input.focus();
            }}>Use saved reading</Button>
          </div>
        </div>
      )}
      {readOnly ? <RecordedValue item={item} recorded={recorded} /> : null}
    </li>
  );
}

/**
 * The reading, on a closed task. Read-only is not the same as invisible: the value is part of what
 * was recorded, and a completed task that hides it is missing the answer somebody wrote down.
 */
function RecordedValue({
  item,
  recorded,
}: {
  item: RunnerChecklistItem;
  recorded: ChecklistValue | undefined;
}) {
  if (item.requiresValue === "number" && recorded?.valueNumber !== null && recorded?.valueNumber !== undefined) {
    return (
      <span className="vh-tnum text-sm text-ink-2">
        {recorded.valueNumber}
        {item.unit === null ? "" : ` ${item.unit}`}
      </span>
    );
  }
  if (item.requiresValue === "text" && recorded?.valueText !== null && recorded?.valueText !== undefined) {
    return <span className="text-sm text-ink-2">{recorded.valueText}</span>;
  }
  if (item.requiresValue === "number" || item.requiresValue === "text") {
    return <span className="text-sm text-ink-3">Nothing recorded</span>;
  }
  return null;
}
