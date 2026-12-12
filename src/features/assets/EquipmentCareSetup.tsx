"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import type { manualScheduleOptions, matchingScheduleUnits } from "@/server/documents/equipmentCare";
import { startManualSchedules } from "@/server/actions/maintenance/plans";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { useAction } from "@/features/maintenance/useAction";
import { formatDate } from "@/features/maintenance/dueDate";
import { describeInterval } from "@/features/maintenance/schedule";
import { citedFileHref } from "@/features/maintenance/fileScheduleSource";
import { Button } from "@/ui";

type Offers = ReturnType<typeof manualScheduleOptions>;
type Matches = ReturnType<typeof matchingScheduleUnits>;
type Draft = {
  offers: Offers; today: string; choices: string[]; shared: boolean;
  matches: Matches; alsoApply: string[]; resetUnits?: boolean;
};

function eligible(units: Matches, choices: string[]) {
  return choices.length ? units.filter(unit => choices.every(key => unit.keys.includes(key))) : [];
}

export function EquipmentCareSetup({ accountId, unitId, offers, matches, maxPlans, omitted, today, children }: {
  accountId: string; unitId: string; offers: Offers; matches: Matches; maxPlans: number; omitted: boolean; today: string; children: ReactNode;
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

  if (!draft) return <>
    {offers.length > 0 && <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button variant="primary" size="sm" onClick={() => setDraft({ offers, matches, today, choices: [], alsoApply: [], shared: false })}>
        Choose reminders
      </Button>
      <span className="text-xs text-ink-2">{matches.length ? "Set reminders here or include other units of this model." : "Preview dates together or edit a schedule below."}</span>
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
  const count = draft.choices.length * (1 + selected.length);
  const capacity = Math.floor(maxPlans / Math.max(1, draft.choices.length)) - 1;
  const overLimit = count > maxPlans;
  const file = candidates.length ? draft.offers.find(offer => offer.source.id === candidates[0]!.fileId)?.source : null;
  return <form ref={form} data-unsaved aria-label="Reminders from manuals" className="space-y-3 pb-3"
    onSubmit={async event => {
      event.preventDefault();
      if (!count || overLimit || action.pending || (failure && !retry)) return;
      const result = await action.run({
        expectedAccountId: accountId, unitId, choices: draft.choices, requestId: action.requestKey, shared: draft.shared,
        ...(draft.alsoApply.length ? { alsoApply: draft.alsoApply } : {}),
      });
      if (result) close();
    }}>
    <p className="text-sm text-ink-2">Choose the work you want to track. Dates count from {formatDate(draft.today)}.
      After that, each reminder follows the last time you record the work.</p>
    {omitted && <p className="text-xs text-ink-2">Existing schedules and conflicting instructions are left out.</p>}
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
      </fieldset>)}
    </div>
    {draft.resetUnits && <p role="status" className="text-sm text-ink-2">
      Some units do not match all your choices and were removed. Check the selection before saving.
    </p>}
    {file && <fieldset disabled={locked} className="min-w-0 rounded-lg border border-line bg-surface px-3 pb-2">
      <legend className="float-left w-full pt-3 font-medium">Also schedule for matching equipment</legend>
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
      <p className="font-medium">{draft.choices.length} {draft.choices.length === 1 ? "task" : "tasks"} on {selected.length + 1} units, including this one</p>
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
