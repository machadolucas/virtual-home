"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useRecordActivity } from "@/features/records/RecordActivity";
import { HA_LINK_ROLE_LABEL } from "@/features/assets/labels";
import { useAction } from "@/features/settings/actionClient";
import { relinkHa } from "@/server/actions/assets/haLinks";
import { repairEvidenceText } from "@/features/assets/haLink";
import type { RepairChoices, RepairOption } from "@/server/queries/assets/repair";
import { Button, Dialog, Field, Input } from "@/ui";

const accountChanged = "Sign back into the account that opened this equipment to review the link.";

export function RepairLinkDialog({ assetId, accountId, linkId, subject, device, triggerLabel, triggerName, onReview }: {
  assetId: string; accountId: string; linkId: string; subject: string; device: boolean;
  triggerLabel?: string; triggerName?: string;
  onReview?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const active = useRecordActivity();
  const [search, setSearch] = useState({ query: "", page: 1 });
  const [reply, setReply] = useState<{ search: typeof search; data?: RepairChoices; error?: string }>();
  const [picked, setSelected] = useState<RepairOption | null>(null);
  const current = reply?.search === search ? reply : undefined;
  const [submitted, setSubmitted] = useState<{ choice: RepairOption; data: RepairChoices;
    assetId: string; linkId: string; expectedAccountId: string; idempotencyKey: string } | null>(null);
  const call = useAction(relinkHa, { successTitle: "Home Assistant link repaired", showErrorToast: false,
    keepUnconfirmedOn: ["unauthorized", "ha_link_account_changed"],
    messages: { ha_repair_changed: "This link or the proposed replacement changed. Review the current options.", ha_link_account_changed: accountChanged },
    onSuccess: () => { setOpen(false); onReview?.(false); setSelected(null); setSubmitted(null); window.dispatchEvent(new Event("vh:notifications")); router.refresh(); } });
  const uncertain = call.unconfirmed;
  const locked = call.pending || uncertain;
  const name = device ? "devices" : "entities";
  useEffect(() => {
    if (!open || !active || uncertain) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => { controller.abort(); setReply({ search, error: "The registry search timed out." }); }, 10000);
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ link: linkId, q: search.query, page: String(search.page) });
        const res = await fetch(`/api/equipment/${encodeURIComponent(assetId)}/ha-repairs?${params}`,
          { cache: "no-store", signal: controller.signal, headers: { "x-vh-account": accountId } });
        if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? accountChanged : res.status === 409
          ? "This link no longer needs this repair. Close to see the current equipment." : "Home Assistant replacements could not be loaded.");
        const data = await res.json() as RepairChoices;
        if (!controller.signal.aborted) setReply({ search, data });
      } catch (error) {
        if (!controller.signal.aborted) setReply({ search, error: error instanceof Error ? error.message : "Unable to read the registry." });
      } finally { clearTimeout(timeout); }
    }, search.query ? 160 : 0);
    return () => { controller.abort(); clearTimeout(timeout); clearTimeout(timer); };
  }, [assetId, accountId, linkId, search, active, open, uncertain]);

  function updateSearch(next: typeof search) { setSelected(null); call.reset(); setSearch(next); }
  const data = uncertain && submitted ? submitted.data : current?.data;
  const suggested = data?.options.find(option => option.suggested);
  const selected = uncertain ? submitted?.choice : picked
    ? data?.options.find(option => option.reviewKey === picked.reviewKey) : suggested;
  return <Dialog open={open && active} onOpenChange={next => {
    if (call.pending) return;
    if (!next && uncertain && !window.confirm("The replacement may have saved. Leave without confirming?")) return;
    if (next && !uncertain) updateSearch({ query: "", page: 1 });
    onReview?.(next);
    setOpen(next);
    if (!next) router.refresh();
  }} title={`Repair the link to ${subject}`} size="lg" description="Review the replacement before changing this equipment link."
    trigger={<Button size="sm" className="min-h-11 md:min-h-9" aria-label={triggerName}>{triggerLabel ?? "Review replacements"}</Button>}>
    <div className="space-y-3">
    <Field label={`Search Home Assistant ${name}`} help="Search by name, room or registry ID.">
      {({ id, describedBy }) => <Input id={id} type="search" maxLength={160} value={search.query} disabled={locked}
        aria-describedby={describedBy} onChange={event => updateSearch({ query: event.target.value, page: 1 })} />}
    </Field>
    {!current && !data && <p role="status">Loading replacements…</p>}
    {current?.error && !data && <><p role="alert">{current.error}</p><Button size="sm" onClick={() => updateSearch({ ...search })}>Refresh options</Button></>}
    {data && <>
      <p className="text-sm"><strong>{data.equipment}</strong> · {HA_LINK_ROLE_LABEL[data.role]} · {data.previousLabel}</p>
      {data.options.length ? <fieldset disabled={locked} className="space-y-1">
        <legend className="font-medium text-ink">{search.query ? "Search results" : suggested ? "Suggested reading" : "Possible replacements"}</legend>
        <div className="max-h-60 overflow-y-auto divide-y divide-line">{data.options.map(option => <label key={option.id}
          className="flex min-h-11 cursor-pointer items-start gap-2 py-2">
          <input type="radio" name={`replacement-${linkId}`} className="mt-1 shrink-0" checked={selected?.id === option.id}
            onChange={() => { call.reset(); setSelected(option); }} />
          <span className="min-w-0 break-words"><strong>{option.label}</strong>
            <span className="block text-xs text-ink-2 [overflow-wrap:anywhere]">{[option.address !== option.label && option.address, option.context].filter(Boolean).join(" · ")}</span>
            <span className="block text-xs text-ink-3">{repairEvidenceText[option.evidence]}</span>
          </span></label>)}</div>
      </fieldset> : <p role="status">{search.query ? `No matching ${name}. Try another name or room.` : `No matching replacement is known. Search for the intended ${device ? "device" : "entity"}, or leave the link missing.`}</p>}
      {(search.page > 1 || data.hasMore) && <div className="flex gap-2">
        <Button size="sm" disabled={locked || search.page === 1} onClick={() => updateSearch({ ...search, page: search.page-1 })}>Previous</Button>
        <span>Page {search.page}</span><Button size="sm" disabled={locked || !data.hasMore} onClick={() => updateSearch({ ...search, page: search.page+1 })}>Next</Button>
      </div>}
      {selected && <div className="space-y-1 rounded border border-line p-3 text-sm [overflow-wrap:anywhere]">
        <p><strong>{data.equipment}</strong> will use <strong>{selected.label}</strong> for {HA_LINK_ROLE_LABEL[data.role].toLowerCase()}.</p>
        <p>{device ? "Future readings and available controls for this connection will come from the selected device." : "Future readings or controls for this link will use the selected entity."} The link keeps its role and notes.</p>
        {selected.otherEquipment.length > 0 && <p>This hardware is also linked to {selected.otherEquipment.join(", ")}. Those links stay in place.</p>}
        {data.role === "battery_level" && <p>Future low-battery checks for this link will use the replacement reading.</p>}
        {data.entityRules > 0 && <p>{data.entityRules} {data.entityRules === 1 ? "rule remains" : "rules remain"} assigned to the previous entity. Review entity-specific rules in Home Assistant settings.</p>}
        <details className="text-xs text-ink-2">
          <summary className="cursor-pointer py-2">Compare Home Assistant IDs</summary>
          <dl><dt>Previous registry ID</dt><dd><code>{data.previousId ?? "Unavailable"}</code></dd>
            <dt className="mt-1">Selected registry ID</dt><dd><code>{selected.id}</code></dd></dl>
        </details>
      </div>}
      {call.error && <div><p role="alert">{call.error}</p>{!locked && <Button size="sm" onClick={() => updateSearch({ ...search })}>Refresh options</Button>}</div>}
      <Button variant="primary" disabled={!selected} loading={call.pending} onClick={() => {
        const request = uncertain ? submitted : selected && { choice: selected, data, assetId, linkId,
          expectedAccountId: accountId, idempotencyKey: call.idempotencyKey };
        if (!request || call.pending) return;
        setSubmitted(request);
        const { choice } = request;
        call.run({ assetId: request.assetId, linkId: request.linkId, expectedAccountId: request.expectedAccountId,
          registryId: choice.id, reviewKey: choice.reviewKey, suggested: choice.suggested, idempotencyKey: request.idempotencyKey });
      }}>{uncertain ? "Confirm repair" : "Use this replacement"}</Button>
    </>}
  </div></Dialog>;
}
