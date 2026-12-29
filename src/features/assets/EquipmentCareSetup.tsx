"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { reviewedManualOptions, matchingScheduleUnits } from "@/server/documents/equipmentCare";
import { startManualSchedules } from "@/server/actions/maintenance/plans";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { newRequestKey, useAction } from "@/features/maintenance/useAction";
import { formatDate } from "@/features/maintenance/dueDate";
import { describeInterval } from "@/features/maintenance/schedule";
import { citedFileHref } from "@/features/maintenance/fileScheduleSource";
import { Button } from "@/ui";

type Offers = ReturnType<typeof reviewedManualOptions>;
type Matches = ReturnType<typeof matchingScheduleUnits>;
type Draft = {
  offers: Offers; today: string; choices: string[]; shared: boolean;
  later: boolean; instructions: Record<string, string>;
  matches: Matches; alsoApply: string[]; resetUnits?: boolean;
  maxPlans: number; omitted: boolean; partial: boolean;
};
type Instructions = { choice: string; version: string }[];

function submission(draft: Draft, accountId: string, unitId: string, instructions: Instructions) {
  return {
    expectedAccountId: accountId, unitId, choices: draft.choices, requestId: newRequestKey(), shared: draft.shared,
    ...(draft.later ? { otherUnitsOnly: true as const } : {}),
    ...(instructions.length ? { instructions } : {}),
    ...(draft.alsoApply.length ? { alsoApply: draft.alsoApply } : {}),
  };
}

function eligible(units: Matches, choices: string[]) {
  return choices.length ? units.filter(unit => choices.every(key => unit.keys.includes(key))) : [];
}

// A tab panel can unmount while a save is in flight. Keep both the reviewed values
// and the exact submitted request with the record, including its unsaved indicator.
function useCareState(accountId: string, unitId: string, scope: RefObject<HTMLSpanElement | null>) {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft | null>(null);
  const submitted = useRef<ReturnType<typeof submission> | null>(null);
  const inFlight = useRef(false);
  const action = useAction(startManualSchedules, { inlineErrors: true, success: "Reminders scheduled" });
  const failure = action.failure?.error;
  const accountChanged = failure === "unauthorized" || failure === "plan_file_account_changed";
  const retry = failure === "connection_lost" || failure === "internal" || accountChanged;
  const locked = action.pending || !!failure;
  function close() {
    if (scope.current) clearEditorDirty(scope.current);
    submitted.current = null;
    setDraft(null);
    action.clearFailure();
  }
  function change(next: Draft) {
    if (locked || inFlight.current) return;
    if (scope.current) {
      if (next.choices.length || next.shared) markEditorDirty(scope.current);
      else clearEditorDirty(scope.current);
    }
    setDraft(next);
  }
  async function submit(instructions: Instructions) {
    if (!draft || inFlight.current || (locked && !retry)) return;
    inFlight.current = true;
    try {
      submitted.current ??= submission(draft, accountId, unitId, instructions);
      if (await action.run(submitted.current)) close();
    } finally { inFlight.current = false; }
  }
  function dismiss(refresh = false) {
    if (inFlight.current || action.pending) return;
    if (retry && !window.confirm("The reminders may have been saved. Leave without confirming?")) return;
    close();
    if (failure || refresh) router.refresh();
  }
  return { accountId, unitId, draft, change, submit, dismiss, pending: action.pending, failure, accountChanged, retry, locked };
}

const CareContext = createContext<ReturnType<typeof useCareState> | null>(null);
export function EquipmentCareProvider({ accountId, unitId, children }: {
  accountId: string; unitId: string; children: ReactNode;
}) {
  const scope = useRef<HTMLSpanElement>(null);
  const state = useCareState(accountId, unitId, scope);
  return <CareContext.Provider value={state}>
    <span hidden data-unsaved data-preserve-on-refresh ref={scope} />
    {children}
  </CareContext.Provider>;
}

export function useEquipmentCareDraft() {
  return Boolean(useContext(CareContext)?.draft);
}

export function EquipmentCareDetails({ children }: { children: ReactNode }) {
  const details = useRef<HTMLDetailsElement>(null);
  const drafting = useEquipmentCareDraft();
  useLayoutEffect(() => {
    if (drafting && details.current) details.current.open = true;
  }, [drafting]);
  return <details ref={details} data-manual-care className="rounded-lg border border-line bg-surface-2 px-3">
    {children}
  </details>;
}

/** A refresh can remove the last manual, including between submission and confirmation. */
export function EquipmentCareRecovery() {
  const state = useContext(CareContext);
  if (!state?.draft) return null;
  return <div data-manual-care tabIndex={-1} className="space-y-2 rounded-lg border border-line p-3 text-sm [overflow-wrap:anywhere]">
    <p role="status">These suggestions are no longer listed. Check the original manual before continuing.</p>
    {state.pending || state.retry ? <ReminderForm state={state} draft={state.draft} /> : <>
      {state.draft.offers.filter(offer => offer.choices.some(item => state.draft?.choices.includes(item.key))).map(offer =>
        <p key={offer.title}>{offer.title} · <Link href={citedFileHref(offer.source.id, offer.source.page, state.unitId)}
          prefetch={false} scroll={false} className="text-accent-text underline">
          {offer.source.name} · page {offer.source.page}
        </Link></p>)}
      <Button onClick={() => state.dismiss(true)}>Refresh suggestions</Button>
    </>}
  </div>;
}

export function EquipmentCareSetup({ accountId, unitId, offers, later, matches, maxPlans, omitted, partial, today, children }: {
  partial: boolean;
  accountId: string; unitId: string; offers: Offers; later: Offers; matches: Matches; maxPlans: number; omitted: boolean; today: string; children: ReactNode;
}) {
  const state = useContext(CareContext);
  if (!state || state.accountId !== accountId || state.unitId !== unitId) return children;
  const { change, draft } = state;

  function begin(otherUnits: boolean) {
    const list = otherUnits ? later : offers;
    const choices = otherUnits && list.length === 1 ? [list[0]!.choices[0]!.key] : [];
    change({ offers: list, matches, today, choices, alsoApply: [], shared: false, instructions: {}, later: otherUnits,
      maxPlans, omitted, partial });
  }

  if (!draft) return <>
    {(offers.length > 0 || later.length > 0) && <div className="mb-3 flex flex-wrap items-center gap-2">
      {offers.length > 0 && <Button variant="primary" size="sm" onClick={() => begin(false)}>Choose reminders</Button>}
      {later.length > 0 && <Button variant="secondary" size="sm" onClick={() => begin(true)}>Add reminders to other units</Button>}
      <span className="basis-full text-xs text-ink-2">{later.length
        ? "Reuse a reminder you already set up. The original schedule stays the same."
        : matches.length ? "Set reminders here or include other units of this model." : "Preview dates together or edit a schedule below."}</span>
    </div>}
    {children}
  </>;
  return <ReminderForm state={state} draft={draft} />;
}

function ReminderForm({ state, draft }: { state: ReturnType<typeof useCareState>; draft: Draft }) {
  const { unitId, locked, change, submit, dismiss, pending, failure, retry, accountChanged } = state;
  const { maxPlans, omitted } = draft;
  // Previously chosen intervals for other units can originate in a range. Only
  // the original offers distinguish an exact interval from a reviewed choice.
  const fixed = draft.later || draft.partial || draft.alsoApply.length ? [] : draft.offers.flatMap(offer =>
    !offer.approximate && offer.choices.length === 1 ? [offer.choices[0]!.key] : []);
  const allFixed = fixed.every(key => draft.choices.includes(key));

  function pick(offer: Offers[number], key: string) {
    const choices = draft.choices.filter(id => !offer.choices.some(item => item.key === id));
    if (!draft.choices.includes(key)) choices.push(key);
    select(choices);
  }

  function select(choices: string[]) {
    const available = eligible(draft.matches, choices);
    const alsoApply = draft.alsoApply.filter(review => available.some(unit => unit.review === review));
    change({ ...draft, choices, alsoApply, resetUnits: draft.alsoApply.length !== alsoApply.length });
  }

  const candidates = eligible(draft.matches, draft.choices);
  const selected = candidates.filter(unit => draft.alsoApply.includes(unit.review));
  const links = selected.filter(unit => unit.needsManual).length;
  const here = draft.later ? 0 : 1;
  const count = draft.choices.length * (here + selected.length);
  const capacity = Math.floor(maxPlans / Math.max(1, draft.choices.length)) - here;
  const instructions = draft.offers.flatMap(offer => {
    const choice = offer.choices.find(item => draft.choices.includes(item.key));
    const version = offer.previousProcedure ? offer.guides[0]?.id : draft.instructions[offer.choices[0]!.key];
    return choice && version ? [{ choice: choice.key, version }] : [];
  });
  const overLimit = count > maxPlans;
  const file = candidates.length ? draft.offers.find(offer => offer.source.id === candidates[0]!.fileId)?.source : null;
  return <form aria-label="Reminders from manuals" className="space-y-3 pb-3"
    onSubmit={event => {
      event.preventDefault();
      if (count && !overLimit && !pending) void submit(instructions);
    }}>
    <p className="text-sm text-ink-2">Choose the work you want to track. Dates count from {formatDate(draft.today)}.
      After that, each reminder follows the last time you record the work.</p>
    {draft.later && <p className="rounded-md bg-accent-soft p-3 text-sm">Choose the other units below. This unit’s dates, history and reminders stay as they are.</p>}
    {omitted && !draft.later && <p className="text-xs text-ink-2">Existing schedules and conflicting instructions are left out.</p>}
    {fixed.length > 1 && <Button type="button" className="min-h-11 md:min-h-9" disabled={locked}
      onClick={() => select(allFixed ? draft.choices.filter(key => !fixed.includes(key)) : [...new Set([...draft.choices, ...fixed])])}>
      {allFixed ? "Clear" : "Select all"} {fixed.length} fixed intervals
    </Button>}
    <div className="divide-y divide-line border-y border-line">
      {draft.offers.map(offer => <fieldset key={offer.title} disabled={locked} className="min-w-0 space-y-2 py-3">
        <legend className="float-left w-full font-medium">{offer.title}</legend>
        <p className="clear-both text-sm text-ink-2">{offer.instruction}</p>
        <Link href={citedFileHref(offer.source.id, offer.source.page, unitId)} prefetch={false} scroll={false}
          className="inline-block max-w-full text-xs text-accent-text underline underline-offset-2 [overflow-wrap:anywhere]">
          {offer.source.name} · page {offer.source.page}
        </Link>
        {offer.approximate && <p className="text-xs text-ink-2">Approximate interval in the manual</p>}
        {offer.choices.length > 1 && <p className="text-xs text-ink-2">Choose one interval from the range in the manual.</p>}
        <div className="flex flex-wrap gap-2">
          {offer.choices.map(({ key, rule, due }) => {
            const active = draft.choices.includes(key);
            return <button key={key} type="button" aria-pressed={active} onClick={() => pick(offer, key)}
              className="flex min-h-11 items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-left hover:border-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:border-accent aria-pressed:bg-accent-soft aria-pressed:text-accent-text">
              <span className="grid size-4 shrink-0 place-items-center rounded border border-current">{active && <Check className="size-3" aria-hidden="true" />}</span>
              <span className="font-medium">Every {describeInterval(rule.every, rule.unit)}
                <span className="block text-xs font-normal text-ink-2">First due {formatDate(due)}</span>
              </span>
            </button>;
          })}
        </div>
        {offer.guides.length > 0 && offer.choices.some(item => draft.choices.includes(item.key)) &&
          <GuideChoice offer={offer} value={draft.instructions[offer.choices[0]!.key] ?? ""}
            onChange={version => change({ ...draft, instructions: { ...draft.instructions, [offer.choices[0]!.key]: version } })} />}
      </fieldset>)}
    </div>
    {draft.resetUnits && <p role="status" className="text-sm text-ink-2">
      Some units do not match all your choices and were removed. Check the selection before saving.
    </p>}
    {draft.later && draft.choices.length > 0 && !file && <p role="status" className="text-sm text-due">
      No other unit needs this whole set. Choose one task at a time.
    </p>}
    {file && <fieldset disabled={locked} className="min-w-0 rounded-lg border border-line bg-surface px-3 pb-2">
      <legend className="float-left w-full pt-3 font-medium">{draft.later ? "Choose other equipment" : "Also schedule for matching equipment"}</legend>
      <p className="clear-both pt-1 text-xs text-ink-2">
        Only units of the same model that can use every selected reminder are shown. Each keeps its own history.
      </p>
      {candidates.length > capacity && <p className="mt-2 text-sm font-medium">
        Choose up to {capacity} more {capacity === 1 ? "unit" : "units"} for these tasks.
      </p>}
      {candidates.length > 1 && candidates.length <= capacity && <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium">
        <input type="checkbox" className="size-4" checked={selected.length === candidates.length}
          ref={node => { if (node) node.indeterminate = selected.length > 0 && selected.length < candidates.length; }}
          onChange={event => change({ ...draft, alsoApply: event.target.checked ? candidates.map(unit => unit.review) : [] })} />
        Include all {candidates.length} matches
      </label>}
      <div className="max-h-60 divide-y divide-line overflow-y-auto">
        {candidates.map(unit => {
          const checked = draft.alsoApply.includes(unit.review);
          return <label key={unit.review}
            className="flex min-h-12 cursor-pointer flex-wrap items-center gap-x-2 rounded-md p-2 hover:bg-surface-2 has-checked:bg-accent-soft">
            <input type="checkbox" className="size-4 shrink-0" checked={checked}
              disabled={!checked && selected.length >= capacity}
              onChange={() => change({ ...draft, alsoApply: checked
                ? draft.alsoApply.filter(value => value !== unit.review) : [...draft.alsoApply, unit.review] })} />
            <span className="min-w-0 flex-1 basis-36">
              <span className="block font-medium">{unit.name}</span>
              <span className="block text-xs text-ink-2">{unit.detail}</span>
            </span>
            <span className="ml-auto text-xs text-ink-2">{unit.needsManual ? "Link manual" : "Manual linked"}</span>
          </label>;
        })}
      </div>
    </fieldset>}
    <label className="flex min-h-11 items-center gap-2">
      <input type="checkbox" checked={draft.shared} disabled={locked} onChange={event => change({ ...draft, shared: event.target.checked })} />
      Assign to the whole household instead of just me
    </label>
    {selected.length > 0 && <div role="status" className="rounded-lg bg-accent-soft p-3 text-sm">
      <p className="font-medium">{draft.choices.length} {draft.choices.length === 1 ? "task" : "tasks"} on {selected.length + here} {selected.length + here === 1 ? "unit" : "units"}{draft.later ? "" : ", including this one"}</p>
      <p>Each unit gets a separate reminder.
        {links > 0 && <> This also links <strong>{file?.name}</strong> to {links} {links === 1 ? "unit" : "units"}.</>}
      </p>
    </div>}
    {overLimit && <p role="alert" className="text-sm text-overdue">Select fewer units or tasks to start up to {maxPlans} schedules at once.</p>}
    {failure && <p role="alert" className="text-sm text-overdue">{accountChanged
      ? "Sign-in changed. Check Maintenance plans under the original account before scheduling again."
      : retry
      ? "No confirmation came back. Retry to check the same schedules without creating duplicates."
      : "The equipment, manuals or dates may have changed. Refresh the list before choosing again."}</p>}
    <div className="flex flex-wrap gap-2">
      {(!failure || retry) && <Button variant="primary" type="submit" disabled={!count || overLimit || pending} loading={pending}>
        {retry ? "Confirm saved schedules" : count ? `Start ${count} schedule${count === 1 ? "" : "s"}` : "Start schedules"}
      </Button>}
      <Button type="button" variant="secondary" disabled={pending} onClick={() => dismiss()}>
        {failure ? "Refresh suggestions" : "Back to suggestions"}
      </Button>
    </div>
  </form>;
}

function GuideChoice({ offer, value, onChange }: { offer: Offers[number]; value: string; onChange: (version: string) => void }) {
  const first = offer.guides[0]!;
  const selected = offer.previousProcedure ? first : offer.guides.find(guide => guide.id === value);
  return <div className="rounded-md bg-surface px-3 py-2 text-sm">
    {offer.previousProcedure ? <p className="font-medium">Includes {first.title}</p>
      : offer.guides.length === 1 ? <label className="flex min-h-11 cursor-pointer items-center gap-2">
        <input type="checkbox" className="size-4 shrink-0" checked={!!selected}
          onChange={event => onChange(event.target.checked ? first.id : "")} />
        Include instructions · {first.title}
      </label> : <label className="block">
        Instructions from this page
        <select className="my-1 block min-h-11 w-full rounded-md border border-line bg-surface" value={value}
          onChange={event => onChange(event.target.value)}>
          <option value="">Reminder only</option>
          {offer.guides.map(guide => <option key={guide.id} value={guide.id}>{guide.title} · v{guide.version}</option>)}
        </select>
      </label>}
    {(selected || offer.guides.length === 1) && <Link prefetch={false} scroll={false}
      href={`/procedures/${(selected ?? first).procedureId}`} className="inline-flex min-h-9 items-center text-xs text-accent-text underline">
      Review {(selected ?? first).steps} {(selected ?? first).steps === 1 ? "step" : "steps"} · version {(selected ?? first).version}
    </Link>}
  </div>;
}
