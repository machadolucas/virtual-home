import { useState, type RefObject } from "react";
import { ArrowDown } from "lucide-react";
import { useAction } from "@/features/settings/actionClient";
import { saveHouseRooms } from "@/server/actions/assets/roomDifferences";
import type { RoomDifference } from "@/server/queries/assets/roomDifferences";
import { Button, Checkbox, Dialog } from "@/ui";

/** Filing a unit in a different room can be deliberate. Leave every choice off by default. */
export function RoomReview({ accountId, rows, returnFocusRef, onCancel, onSaved }: {
  accountId: string;
  rows: RoomDifference[];
  returnFocusRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const call = useAction(saveHouseRooms, {
    messages: {
      equipment_changed: "A record or room changed. Nothing was updated. Close and refresh before reviewing again.",
      account_changed: "Return to the account that started this review.",
    },
    showErrorToast: false,
    successTitle: "Equipment locations updated",
    successDescription: result => result.updatedCount === 1 ? "One unit now follows its House marker."
      : `${result.updatedCount} units now follow their House markers.`,
    onSuccess: onSaved,
  });
  const locked = call.pending || call.unconfirmed;
  const count = selected.size;
  function cancel() {
    if (call.pending) return;
    if (call.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?")) return;
    onCancel();
  }
  return (
    <Dialog open hideClose title="Compare rooms" returnFocusRef={returnFocusRef}
      description="These records are filed in a different room from their House marker. Choose which ones should follow the marker now and when it moves."
      onOpenChange={open => { if (!open) cancel(); }}
      footer={<>
        {call.error && <p role="alert" className="w-full text-sm text-overdue">{call.error}</p>}
        <Button variant="ghost" className="min-h-11 md:min-h-9" disabled={call.pending} onClick={cancel}>Cancel</Button>
        <Button variant="primary" className="min-h-11 md:min-h-9" disabled={!count} loading={call.pending}
          onClick={() => call.run({ accountId, rows: rows.filter(row => selected.has(row.assetId)),
            idempotencyKey: call.idempotencyKey })}>
          {call.unconfirmed ? "Confirm save" : count ? `Update ${count} ${count === 1 ? "record" : "records"}` : "Use House rooms"}
        </Button>
      </>}>
      <div className="space-y-3">
        <p className="text-sm text-ink-2">This clears the selected room overrides. Markers and Home Assistant stay as they are.</p>
        {rows.length > 1 && rows.length <= 200 && (
          <Checkbox label={`Select all ${rows.length} shown`} disabled={locked}
            checked={count === rows.length ? true : count > 0 ? "indeterminate" : false}
            onCheckedChange={checked => setSelected(new Set(checked === true ? rows.map(row => row.assetId) : []))} />
        )}
        {rows.length > 200 && <p className="text-sm text-ink-2">Choose up to 200 at a time.</p>}
        <ul className="divide-y divide-line rounded-md border border-line">
          {rows.map(row => (
            <li key={row.assetId} className="relative px-3 py-2 [overflow-wrap:anywhere] hover:bg-surface-2">
              <Checkbox checked={selected.has(row.assetId)}
                className="[&_button]:relative [&_button]:z-10 [&_label]:after:absolute [&_label]:after:inset-0"
                disabled={locked || (count >= 200 && !selected.has(row.assetId))}
                label={row.name}
                hint={<span className="grid gap-1">
                  <span>Filed in · {row.assignedPath}</span>
                  <span className="flex items-start gap-1 font-medium text-ink">
                    <ArrowDown className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    House · {row.mappedPath}
                  </span>
                </span>}
                onCheckedChange={checked => setSelected(previous => {
                  const next = new Set(previous);
                  if (checked === true) next.add(row.assetId);
                  else next.delete(row.assetId);
                  return next;
                })} />
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}
