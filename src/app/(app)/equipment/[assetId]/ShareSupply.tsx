"use client";

import { startTransition, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CONSUMABLE_ROLE_LABEL } from "@/features/assets/labels";
import { formatQuantity } from "@/features/inventory/units";
import { useAction } from "@/features/settings/actionClient";
import { readSupplyMatches, saveSupplyMatches } from "@/server/actions/assets/supplyMatches";
import type { SaveSupplyMatchesInput, SupplyMatchReview } from "@/server/queries/assets/supplyMatches";
import { Button, Checkbox, Dialog } from "@/ui";

type Source = Pick<SaveSupplyMatchesInput, "accountId" | "sourceAssetId" | "consumableId">;
type Review = { source: Source; matches?: SupplyMatchReview; error?: string };
const limit = 200;
const messages = {
  account_changed: "Return to the account that opened this equipment.",
  supply_matches_changed: "The supply or equipment changed. Refresh the matches and choose again.",
};

export function ShareSupply({ accountId, sourceAssetId, consumableId, eligibleCount, partName }:
  Source & { eligibleCount: number; partName: string }) {
  const router = useRouter();
  const [review, setReview] = useState<Review | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const submitted = useRef<SaveSupplyMatchesInput | null>(null);
  const save = useAction(saveSupplyMatches, {
    messages,
    showErrorToast: false,
    successTitle: "Supply added",
    successDescription: ({ addedCount }) =>
      `${review?.matches?.partName ?? partName} added to ${addedCount} ${addedCount === 1 ? "unit" : "units"}.`,
    onSuccess: () => {
      setReview(null);
      router.refresh();
    },
  });

  function load(source: Source) {
    save.reset();
    submitted.current = null;
    setSelected(new Set());
    // Resolve only the review that requested these matches, including after a quick close and reopen.
    const request = { source };
    setReview(request);
    startTransition(async () => {
      let result: Review;
      try {
        const response = await readSupplyMatches(source);
        if (response.ok) result = { source, matches: response.data };
        else result = { source, error: response.error === "account_changed" || response.error === "unauthorized"
          ? messages.account_changed : response.error === "supply_matches_changed"
            ? "This supply can no longer be shared from here. Close to reload the equipment."
            : "Could not load matching equipment. Refresh to try again." };
      } catch {
        result = { source, error: "Could not reach Virtual Home. Check your connection and try again." };
      }
      setReview(current => current === request ? result : current);
    });
  }

  const matches = review?.matches;
  const eligible = matches?.units.filter(unit => unit.reviewHash !== null) ?? [];
  const excluded = matches?.units.filter(unit => unit.reviewHash === null) ?? [];
  const count = selected.size;
  const refresh = Boolean(review?.error || (save.error && !save.unconfirmed) || (matches && !eligible.length));
  const locked = save.pending || save.unconfirmed || refresh;

  function close() {
    if (save.pending) return;
    if (save.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?")) return;
    setReview(null);
    if (save.unconfirmed || refresh) router.refresh();
  }

  function submit() {
    if (!review || !count || save.pending || refresh) return;
    if (!submitted.current) {
      submitted.current = {
        ...review.source,
        requestId: save.idempotencyKey,
        targets: eligible.flatMap(({ assetId, reviewHash }) => selected.has(assetId) && reviewHash !== null
          ? [{ assetId, reviewHash }] : []),
      };
    }
    save.run(submitted.current);
  }

  return (
    <Dialog open={review !== null} hideClose title="Use on matching units"
      description="Choose other units of the same model. Notes stay on the original unit. Stock stays unchanged."
      onOpenChange={open => open ? load({ accountId, sourceAssetId, consumableId }) : close()}
      trigger={<Button size="sm" className="min-h-11 md:min-h-8">
        Use on matching units ({eligibleCount})<span className="sr-only"> for {partName}</span>
      </Button>}
      footer={<>
        {save.error && <p role="alert" className="w-full text-sm text-overdue">{save.error}</p>}
        <Button className="min-h-11 md:min-h-9" variant="ghost" onClick={close} disabled={save.pending}>Close</Button>
        {review && refresh
          ? <Button className="min-h-11 md:min-h-9" onClick={() => load(review.source)}>Refresh matches</Button>
          : eligible.length > 0 && <Button className="min-h-11 md:min-h-9" variant="primary"
              loading={save.pending} disabled={!count} onClick={submit}>
              {save.unconfirmed ? "Confirm save" : count ? `Add to ${count} ${count === 1 ? "unit" : "units"}` : "Add supply"}
            </Button>}
      </>}>
      {review?.error ? <p role="alert" className="text-overdue">{review.error}</p> :
        !matches ? <p role="status">Finding matching units…</p> :
        <div className="space-y-3 [overflow-wrap:anywhere]">
          <div className="rounded-md bg-surface-2 px-3 py-2">
            <p className="font-medium text-ink">{matches.partName}</p>
            <p>{CONSUMABLE_ROLE_LABEL[matches.role]} · {formatQuantity(matches.qtyMilli, matches.unit, matches.isKit)} per change</p>
            <p className="text-xs leading-5">From {matches.sourceName} · {matches.product}</p>
          </div>
          {matches.role === "battery" && <p>Future battery tasks can use this amount. Completing one can deduct it from stock.</p>}
          {eligible.length === 0 ? <p role="status">No other matching units can use this supply right now.</p> : <>
            {eligible.length > 1 && eligible.length <= limit && (
              <Checkbox label={`Select all ${eligible.length} matches`} disabled={locked}
                checked={count === eligible.length ? true : count > 0 ? "indeterminate" : false}
                onCheckedChange={checked => setSelected(new Set(checked === true ? eligible.map(row => row.assetId) : []))} />
            )}
            {eligible.length > limit && <div className="flex items-center justify-between gap-2">
              <span>Choose up to {limit} at a time.</span>
              <Button size="sm" disabled={locked} onClick={() => setSelected(new Set(count ? [] :
                eligible.slice(0, limit).map(row => row.assetId)))}>
                {count ? "Clear selection" : `Select first ${limit}`}
              </Button>
            </div>}
            <ul className="divide-y divide-line rounded-md border border-line">
              {eligible.map(unit => <li key={unit.assetId} data-selected={selected.has(unit.assetId)}
                className="relative px-3 py-1 hover:bg-surface-2 data-[selected=true]:bg-accent-soft">
                <Checkbox label={unit.name} hint={unit.detail} checked={selected.has(unit.assetId)}
                  className="[&_button]:relative [&_button]:z-10 [&_label]:after:absolute [&_label]:after:inset-0"
                  disabled={locked || (count >= limit && !selected.has(unit.assetId))}
                  onCheckedChange={checked => setSelected(current => {
                    const next = new Set(current);
                    if (checked === true) next.add(unit.assetId);
                    else next.delete(unit.assetId);
                    return next;
                  })} />
              </li>)}
            </ul>
          </>}
          {excluded.length > 0 && <details>
            <summary className="cursor-pointer py-2 font-medium">Unavailable ({excluded.length})</summary>
            <ul className="divide-y divide-line">
              {excluded.map(unit => <li key={unit.assetId} className="py-2">
                <p className="font-medium text-ink">{unit.name}</p>
                <p className="text-xs leading-5">{unit.detail}</p>
                <p>{unit.reason}</p>
              </li>)}
            </ul>
          </details>}
        </div>}
    </Dialog>
  );
}
