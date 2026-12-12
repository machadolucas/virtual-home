"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import type { reviewedManualOptions, matchingScheduleUnits } from "@/server/documents/equipmentCare";
import { startManualSchedules } from "@/server/actions/maintenance/plans";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { useAction } from "@/features/maintenance/useAction";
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
};

function eligible(units: Matches, choices: string[]) {
  return choices.length ? units.filter(unit => choices.every(key => unit.keys.includes(key))) : [];
}

export function EquipmentCareSetup({ accountId, unitId, offers, later, matches, maxPlans, omitted, today, children }: {
  accountId: string; unitId: string; offers: Offers; later: Offers; matches: Matches; maxPlans: number; omitted: boolean; today: string; children: ReactNode;
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const action = useAction(startManualSchedules, { inlineErrors: true, success: "Reminders scheduled" });
  const failure = action.failure?.error;
  const retry = failure === "connection_lost" || failure === "internal";
  const locked = action.pending || retry;
  const close = () => {
    if (form.current) clearEditorDirty(form.current);
    setDraft(null);
    action.clearFailure();
  };

  function begin(otherUnits: boolean) {
    const list = otherUnits ? later : offers;
    const choices = otherUnits && list.length === 1 ? [list[0]!.choices[0]!.key] : [];
    setDraft({ offers: list, matches, today, choices, alsoApply: [], shared: false, instructions: {}, later: otherUnits });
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

  function pick(offer: Offers[number], key: string) {
    if (!draft || locked) return;
    const choices = draft.choices.filter(id => !offer.choices.some(item => item.key === id));
    if (!draft.choices.includes(key)) choices.push(key);
    const available = eligible(draft.matches, choices);
    const alsoApply = draft.alsoApply.filter(review => available.some(unit => unit.review === review));
    change({ ...draft, choices, alsoApply, resetUnits: draft.alsoApply.length !== alsoApply.length });
  }

  function change(next: Draft) {
    if (locked) return;
    if (form.current) {
      if (next.choices.length || next.shared) markEditorDirty(form.current);
      else clearEditorDirty(form.current);
    }
    setDraft(next);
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
  return <form ref={form} data-unsaved aria-label="Reminders from manuals" className="space-y-3 pb-3"
    onSubmit={async event => {
      event.preventDefault();
      if (!count || overLimit || action.pending || (failure && !retry)) return;
      const result = await action.run({
        expectedAccountId: accountId, unitId, choices: draft.choices, requestId: action.requestKey, shared: draft.shared,
        ...(draft.later ? { otherUnitsOnly: true as const } : {}),
        ...(instructions.length ? { instructions } : {}),
        ...(draft.alsoApply.length ? { alsoApply: draft.alsoApply } : {}),
      });
      if (result) close();
    }}>
    <p className="text-sm text-ink-2">Choose the work you want to track. Dates count from {formatDate(draft.today)}.
      After that, each reminder follows the last time you record the work.</p>
    {draft.later && <p className="rounded-md bg-accent-soft p-3 text-sm">Choose the other units below. This unit’s dates, history and reminders stay as they are.</p>}
    {omitted && !draft.later && <p className="text-xs text-ink-2">Existing schedules and conflicting instructions are left out.</p>}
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
    {failure && <p role="alert" className="text-sm text-overdue">{retry
      ? "No confirmation came back. Retry to check the same schedules without creating duplicates."
      : failure === "plan_file_account_changed" || failure === "unauthorized"
        ? "The signed-in account changed. Reopen this equipment after signing in."
        : "The equipment, manuals or dates may have changed. Refresh the list before choosing again."}</p>}
    <div className="flex flex-wrap gap-2">
      {(!failure || retry) && <Button variant="primary" type="submit" disabled={!count || overLimit || action.pending} loading={action.pending}>
        {retry ? "Confirm saved schedules" : count ? `Start ${count} schedule${count === 1 ? "" : "s"}` : "Start schedules"}
      </Button>}
      <Button type="button" variant="secondary" disabled={action.pending} onClick={() => {
        close();
        if (failure) router.refresh();
      }}>{failure ? "Refresh suggestions" : "Back to suggestions"}</Button>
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
