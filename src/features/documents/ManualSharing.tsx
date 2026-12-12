"use client";

import { useEffect, useId, useRef, useState } from "react";
import { clearEditorDirty, markEditorDirty } from "@/features/forms/unsaved";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { useAction } from "@/features/settings/actionClient";
import { fileSharedManual, readManualMatches } from "@/server/actions/manualSharing";
import type { ManualMatchGroup, shareManual, ShareManualInput } from "@/server/documents/manualSharing";
import { Button, Checkbox } from "@/ui";

type Props = {
  fileId: string; accountId: string;
  initialGroups?: ManualMatchGroup[];
  filings: Array<{ id: string; entityId: string; role: string | null }>;
  onFiled: (result: ReturnType<typeof shareManual>) => void;
};
type Lookup = { key: string; groups: ManualMatchGroup[]; error?: string };
const signIn = "Sign back into the account that opened this manual.";

export function ManualSharing({ fileId, accountId, filings, initialGroups, onFiled }: Props) {
  const active = useRecordActivity();
  const labelId = useId();
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [group, setGroup] = useState<ManualMatchGroup | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [submitted, setSubmitted] = useState<ShareManualInput | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [stale, setStale] = useState(false);
  const [notice, setNotice] = useState("");
  const status = useRef<HTMLParagraphElement>(null);
  const picker = useRef<HTMLFieldSetElement>(null);
  const hasManual = filings.some(row => row.role === "manual");
  // Show the server's suggestions at first paint, with no second read or layout shift.
  const fromServer = attempt === 0 ? initialGroups : undefined;
  const key = JSON.stringify([attempt, filings.map(row => [row.id, row.entityId, row.role])]);
  // A parked title draft can retain its original server tree even after the first manual is linked.
  // Keep the reviewed set fixed until save, including across a refresh or an interrupted reply.
  useEffect(() => {
    if (!active || !hasManual || group || fromServer) return;
    let current = true;
    async function read() {
      try {
        const result = await readManualMatches({ fileId, expectedAccountId: accountId });
        if (!current) return;
        if (result.ok) setLookup({ key, groups: result.data });
        else setLookup({ key, groups: [], error: ["filing_account_changed", "unauthorized"].includes(result.error)
          ? signIn : "Could not check for matching equipment." });
      } catch {
        if (current) setLookup({ key, groups: [], error: "Could not check for matching equipment." });
      }
    }
    void read();
    return () => { current = false; };
  }, [active, hasManual, fileId, accountId, key, group, fromServer]);

  useEffect(() => {
    const target = group ? picker.current : notice ? status.current : null;
    if (target?.getClientRects().length && !target.closest("[inert]")) target.focus();
  }, [group, notice]);

  function finish(message: string) {
    if (picker.current) clearEditorDirty(picker.current);
    setGroup(null); setSelected([]); setSubmitted(null); setConfirming(false); setStale(false); setNotice(message);
  }
  const save = useAction(async (input: ShareManualInput) => {
    const result = await fileSharedManual(input);
    if (!result.ok && ["manual_matches_changed", "manual_request_changed"].includes(result.error)) {
      setConfirming(false);
      setStale(true);
    }
    return result;
  }, {
    showErrorToast: false,
    messages: {
      filing_account_changed: signIn,
      manual_matches_changed: "The equipment or its filings changed. Nothing was added. Review the current matches.",
      manual_request_changed: "This request was already used for a different selection. Check the current matches.",
    },
    onSuccess: result => {
      const count = result.links.filter(link => link.role === "manual").length;
      finish(count === result.ids.length ? "Manual linked to " + count + (count === 1 ? " unit." : " units.")
        : "Some links changed after saving. Linked records shows the current filings.");
      onFiled(result);
    },
  });
  const uncertain = save.unconfirmed || confirming;
  const locked = save.pending || uncertain || stale;
  const matches: Lookup | null = !hasManual ? null : fromServer ? { key, groups: fromServer }
    : lookup?.key === key ? lookup : null;
  if (!group && !notice && !matches?.error && !matches?.groups.length) return null;
  function choose(ids: string[]) {
    if (locked) return;
    if (picker.current) {
      if (ids.length) markEditorDirty(picker.current);
      else clearEditorDirty(picker.current);
    }
    setSelected(ids);
  }
  function submit() {
    if (!group || !selected.length || save.pending || stale) return;
    const request = uncertain && submitted ? submitted : {
      fileId, expectedAccountId: accountId, requestId: save.idempotencyKey, sourceLinkId: group.sourceLinkId,
      targets: group.units.filter(unit => selected.includes(unit.assetId)).map(({ assetId, reviewHash }) => ({ assetId, reviewHash })),
    };
    setConfirming(uncertain);
    setSubmitted(request);
    save.run(request);
  }
  return <section aria-label="Share this manual" className="space-y-2 rounded-lg border border-line bg-surface-2 p-3 text-sm [overflow-wrap:anywhere]">
    {notice && <p role="status" tabIndex={-1} ref={status}>{notice}</p>}
    {!group && matches?.error && <div className="flex flex-wrap items-center gap-2">
      <p role="status">{matches.error}</p>
      <Button size="sm" onClick={() => setAttempt(n => n + 1)}>Check again</Button>
    </div>}
    {!group && matches?.groups.map(item => (
      <div key={item.sourceLinkId} className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 grow basis-48">
          <p id={labelId + item.sourceLinkId} className="font-medium">Same model · {item.product}</p>
          <p className="text-ink-2">Also use this manual on other units like {item.sourceName}?</p>
        </div>
        <Button aria-describedby={labelId + item.sourceLinkId} size="sm" onClick={() => { save.reset(); setNotice(""); setGroup(item); }}>
          Review {item.units.length} {item.units.length === 1 ? "match" : "matches"}
        </Button>
      </div>
    ))}
    {group && <fieldset data-unsaved ref={picker} tabIndex={-1} className="min-w-0 space-y-2">
      <legend className="font-medium">Share this manual · {group.product}</legend>
      <p className="text-ink-2">These installed units match {group.sourceName}. Only the manual is linked. Each unit keeps its own records.</p>
      {group.units.length > 1 && group.units.length <= 100 && <Checkbox label="Select all matches" disabled={locked}
        checked={selected.length === group.units.length || (selected.length ? "indeterminate" : false)}
        onCheckedChange={checked => choose(checked ? group.units.map(unit => unit.assetId) : [])} />}
      {group.units.length > 100 && <p>Select up to 100 units at a time.</p>}
      <div className="max-h-60 divide-y divide-line overflow-y-auto rounded border border-line bg-surface px-3">
        {group.units.map(unit => <Checkbox key={unit.assetId} checked={selected.includes(unit.assetId)}
          disabled={locked || (selected.length >= 100 && !selected.includes(unit.assetId))}
          onCheckedChange={checked => choose(checked ? [...selected, unit.assetId] : selected.filter(id => id !== unit.assetId))}
          label={<>{unit.name}<span className="block text-xs leading-5 text-ink-2">{unit.detail}</span></>} />)}
      </div>
      {save.error && <p role="alert" className="text-overdue">{save.error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {!stale && <Button variant="primary" loading={save.pending} disabled={!selected.length} onClick={submit}>
          {uncertain ? "Confirm manual links" : selected.length ? "Link manual to " + selected.length + (selected.length === 1 ? " unit" : " units") : "Link manual"}
        </Button>}
        {stale && <Button onClick={() => {
          setAttempt(n => n + 1);
          finish("Selection cleared. Only units that still match are offered.");
        }}>Refresh matches</Button>}
        {!locked && <Button variant="ghost" onClick={() => finish("No links added.")}>Cancel</Button>}
      </div>
    </fieldset>}
  </section>;
}
