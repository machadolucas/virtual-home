import { useEffect, useState, type RefObject } from "react";
import Link from "next/link";
import { useAction } from "@/features/settings/actionClient";
import { readBatteryBatch, saveBatteryBatch } from "@/server/actions/ha/batteryBatch";
import type { BatteryBatchReview, BatterySkipReason } from "@/server/queries/assets/batteryBatch";
import { Button, Checkbox, Dialog } from "@/ui";

export type BatterySelection = {
  accountId: string;
  omitted: number;
  rows: { id: string; name: string; locationPath: string | null; hidden: boolean }[];
};

const reasons: Record<BatterySkipReason, string> = {
  equipment: "No longer available for setup",
  reading: "No monitored battery link",
  shared: "Reading shared with another unit",
  hidden: "Hidden, disabled or ignored",
  enabled: "Reminder already on",
  paused: "Reminder paused",
  open_work: "Battery work already open",
};
const errors: Record<string, string> = {
  ha_link_account_changed: "Return to the account that selected this equipment.",
  reminder_changed: "A link, reminder or household setting changed. Close and review the selection again.",
  rule_thresholds_invalid: "Check the low and clear thresholds in household settings.",
  unauthorized: "Sign in again before setting reminders.",
};

export function BatteryBatch({ selection, returnFocusRef, onCancel, onSaved }: {
  selection: BatterySelection;
  returnFocusRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const { accountId, rows, omitted } = selection;
  const [review, setReview] = useState<BatteryBatchReview | null>(null);
  const [loadError, setLoadError] = useState("");
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    let current = true;
    const failure = "Could not check these readings. Close and try again.";
    void readBatteryBatch({ expectedAccountId: accountId, assetIds: rows.map(row => row.id) }).then(result => {
      if (!current) return;
      if (!result.ok) {
        setLoadError(errors[result.error] ?? failure);
        return;
      }
      const visible = new Set(rows.filter(row => !row.hidden).map(row => row.id));
      setChecked(new Set(result.data.eligible.filter(row => visible.has(row.assetId)).map(row => row.assetId)));
      setReview(result.data);
    }, () => { if (current) setLoadError(failure); });
    return () => { current = false; };
  }, [accountId, rows]);

  const save = useAction(saveBatteryBatch, {
    messages: errors,
    showErrorToast: false,
    successTitle: "Battery reminders enabled",
    successDescription: result => result.addedCount === 1 ? "Watching one reading." : `Watching ${result.addedCount} readings.`,
    onSuccess: onSaved,
  });
  const locked = save.pending || save.unconfirmed;
  const byId = new Map(rows.map(row => [row.id, row]));
  const targets = review?.eligible.filter(row => checked.has(row.assetId))
    .map(({ assetId, registryId, reviewHash }) => ({ assetId, registryId, reviewHash })) ?? [];
  function cancel() {
    if (save.pending || (save.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?"))) return;
    onCancel();
  }
  return <Dialog open hideClose title="Battery reminders" returnFocusRef={returnFocusRef}
    description="Use household settings for the checked readings. Each reminder follows its reading if the equipment link moves."
    onOpenChange={open => { if (!open) cancel(); }}
    footer={<>
      {(save.error || loadError) && <p role="alert" className="w-full text-sm text-overdue">{save.error || loadError}</p>}
      <Button variant="ghost" className="min-h-11 md:min-h-9" disabled={save.pending} onClick={cancel}>
        {review?.eligible.length ? "Cancel" : "Close"}
      </Button>
      {!!review?.eligible.length && <Button variant="primary" className="min-h-11 md:min-h-9"
        loading={save.pending} disabled={!targets.length}
        onClick={() => save.run({ expectedAccountId: accountId, targets, requestId: save.idempotencyKey })}>
        {save.unconfirmed ? "Confirm save" : `Turn on ${targets.length} ${targets.length === 1 ? "reminder" : "reminders"}`}
      </Button>}
    </>}>
    {!review && !loadError && <p role="status">Checking battery links…</p>}
    {review && <div className="space-y-3 text-sm text-ink-2">
      {review.eligible.length ? <>
        <p>Open a shared task at or below <strong>{review.low}%</strong> for {review.sustain} min.
          Clear the alert at or above <strong>{review.clear}%</strong> for {review.recovery} min.</p>
        <ul className="divide-y divide-line">
          {review.eligible.map(row => {
            const item = byId.get(row.assetId);
            return <li key={row.assetId} className="py-1 [overflow-wrap:anywhere]">
              <Checkbox checked={checked.has(row.assetId)} disabled={locked} label={row.assetName}
                hint={[item?.hidden && "Hidden by filter", item?.locationPath, row.entityId].filter(Boolean).join(" · ")}
                onCheckedChange={value => {
                  save.reset();
                  const next = new Set(checked);
                  if (value === true) next.add(row.assetId);
                  else next.delete(row.assetId);
                  setChecked(next);
                }} />
            </li>;
          })}
        </ul>
      </> : <p>No new reminders available for this selection.</p>}
      {review.skipped.length > 0 && <details open={!review.eligible.length}>
        <summary className="cursor-pointer py-2 font-medium">Left unchanged ({review.skipped.length})</summary>
        <ul className="divide-y divide-line">{review.skipped.map(({ assetId, reason }) => (
          <li key={assetId} className="flex flex-wrap justify-between gap-1 py-2 [overflow-wrap:anywhere]">
            {locked || reason === "equipment" ? <span>{byId.get(assetId)?.name}</span> :
              <Link href={`/equipment/${encodeURIComponent(assetId)}?tab=connections`} prefetch={false}
                onNavigate={onCancel} className="text-accent-text underline">{byId.get(assetId)?.name}</Link>}
            <span>{reasons[reason]}</span>
          </li>
        ))}</ul>
      </details>}
      {omitted > 0 && <p>{omitted} selected without a direct battery link.</p>}
    </div>}
  </Dialog>;
}
