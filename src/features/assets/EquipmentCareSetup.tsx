"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import type { manualScheduleOptions } from "@/server/documents/equipmentCare";
import { startManualSchedules } from "@/server/actions/maintenance/plans";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { useAction } from "@/features/maintenance/useAction";
import { formatDate } from "@/features/maintenance/dueDate";
import { describeInterval } from "@/features/maintenance/schedule";
import { citedFileHref } from "@/features/maintenance/fileScheduleSource";
import { Button } from "@/ui";

type Offers = ReturnType<typeof manualScheduleOptions>;
type Draft = { offers: Offers; today: string; choices: string[]; shared: boolean };

export function EquipmentCareSetup({ accountId, unitId, offers, omitted, today, children }: {
  accountId: string; unitId: string; offers: Offers; omitted: boolean; today: string; children: ReactNode;
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const action = useAction(startManualSchedules, { inlineErrors: true, success: "Reminders scheduled" });
  const failure = action.failure?.error;
  const retry = failure === "connection_lost";
  const locked = action.pending || retry;
  const close = () => {
    if (form.current) clearEditorDirty(form.current);
    setDraft(null);
    action.clearFailure();
  };

  if (!draft) return <>
    {offers.length > 0 && <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button variant="primary" size="sm" onClick={() => setDraft({ offers, today, choices: [], shared: false })}>
        Choose reminders
      </Button>
      <span className="text-xs text-ink-2">Preview dates together or edit a schedule below.</span>
    </div>}
    {children}
  </>;

  function pick(offer: Offers[number], key: string) {
    if (!draft || locked) return;
    const choices = draft.choices.filter(id => !offer.choices.some(item => item.key === id));
    if (!draft.choices.includes(key)) choices.push(key);
    if (form.current) {
      if (choices.length || draft.shared) markEditorDirty(form.current);
      else clearEditorDirty(form.current);
    }
    setDraft({ ...draft, choices });
  }

  const count = draft.choices.length;
  return <form ref={form} data-unsaved aria-label="Reminders from manuals" className="space-y-3 pb-3"
    onSubmit={async event => {
      event.preventDefault();
      if (!count || action.pending) return;
      const result = await action.run({
        expectedAccountId: accountId, unitId, choices: draft.choices, requestId: action.requestKey, shared: draft.shared,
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
    <label className="flex min-h-11 items-center gap-2">
      <input type="checkbox" checked={draft.shared} disabled={locked} onChange={event => setDraft({ ...draft, shared: event.target.checked })} />
      Assign to the whole household instead of just me
    </label>
    {failure && <p role="alert" className="text-sm text-overdue">{retry
      ? "No confirmation came back. Retry to check the same schedules without creating duplicates."
      : failure === "plan_file_account_changed" || failure === "unauthorized"
        ? "The signed-in account changed. Reopen this equipment after signing in."
        : "The suggestions or dates may have changed. Refresh the list before choosing again."}</p>}
    <div className="flex flex-wrap gap-2">
      {(!failure || retry) && <Button variant="primary" type="submit" disabled={!count || action.pending} loading={action.pending}>
        {retry ? "Confirm saved schedules" : count ? `Start ${count} schedule${count === 1 ? "" : "s"}` : "Start schedules"}
      </Button>}
      <Button type="button" variant="secondary" disabled={action.pending} onClick={() => {
        close();
        if (failure) router.refresh();
      }}>{failure ? "Refresh suggestions" : "Back to suggestions"}</Button>
    </div>
  </form>;
}
