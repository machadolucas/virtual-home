import { useState, type RefObject } from "react";
import { ASSET_CATEGORIES, type AssetCategory } from "@/db/schema";
import { CATEGORY_LABEL } from "@/features/assets/labels";
import { SYMBOL_LABEL } from "@/house/model/placementSymbols";
import { useAction } from "@/features/settings/actionClient";
import { bulkCategorizeEquipment } from "@/server/actions/assets/bulk";
import type { EquipmentListRow } from "@/server/queries/assets/list";
import { Button, Dialog, Field, Select } from "@/ui";

export type CategoryReview = Pick<EquipmentListRow,
  "id" | "name" | "locationPath" | "manufacturer" | "modelName" | "category" | "updatedAtMs" | "houseSymbol"
> & { hidden: boolean };

export function CategoryDialog({
  rows, returnFocusRef, onCancel, onSaved,
}: {
  rows: CategoryReview[];
  returnFocusRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onSaved: (summary: string) => void;
}) {
  const [category, setCategory] = useState<AssetCategory | "">("");
  const count = category ? rows.filter((row) => row.category !== category).length : 0;
  const hidden = rows.filter((row) => row.hidden).length;
  const call = useAction(bulkCategorizeEquipment, {
    messages: {
      equipment_changed: "A selected record changed. Nothing was updated. Close and refresh the list before trying again.",
    },
    showErrorToast: false,
    onSuccess: result => onSaved(`${result.changedCount} ${result.changedCount === 1 ? "record" : "records"} moved to ${category && CATEGORY_LABEL[category]}.`),
  });

  function cancel() {
    if (call.pending) return;
    if (call.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?")) return;
    onCancel();
  }

  return (
    <Dialog
      open
      hideClose
      returnFocusRef={returnFocusRef}
      onOpenChange={(open) => { if (!open) cancel(); }}
      title="Change category"
      description={`${rows.length} selected${hidden ? ` · ${hidden} hidden by the filter` : ""}`}
      footer={
        <>
          {call.error && <p role="alert" className="w-full text-sm text-overdue">{call.error}</p>}
          <Button className="min-h-11 md:min-h-9" variant="ghost" onClick={cancel} disabled={call.pending}>Cancel</Button>
          <Button
            className="min-h-11 md:min-h-9"
            variant="primary"
            loading={call.pending}
            disabled={!count}
            onClick={() => call.run({
              selection: rows.map(({ id, category, updatedAtMs, houseSymbol }) => ({ assetId: id, category, updatedAtMs, houseSymbol })),
              category,
              idempotencyKey: call.idempotencyKey,
            })}
          >
            {call.unconfirmed ? "Confirm save" : count ? `Update ${count} ${count === 1 ? "record" : "records"}` : "Update category"}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="New category">
          {({ id }) => (
            <Select id={id} placeholder="Choose a category" value={category}
              disabled={call.pending || call.unconfirmed}
              onValueChange={(value) => { call.reset(); setCategory(value as AssetCategory); }}
              options={ASSET_CATEGORIES.map((value) => ({ value, label: CATEGORY_LABEL[value] }))}
            />
          )}
        </Field>
        <p className="text-xs leading-5 text-ink-3">
          Locations, system memberships and Home Assistant links stay the same.
        </p>
        {category && count < rows.length && (
          <p role="status" className="text-sm">{rows.length - count} already in {CATEGORY_LABEL[category]}.</p>
        )}
        <ul aria-label="Review selected equipment" tabIndex={0}
          className="max-h-64 divide-y divide-line overflow-y-auto rounded-md border border-line focus-visible:outline-ring">
          {rows.map((row) => (
            <li key={row.id} className="space-y-0.5 px-3 py-2 [overflow-wrap:anywhere]">
              <span className="block font-medium text-ink">{row.name}</span>
              <span className="block text-xs leading-5 text-ink-3">
                {[row.locationPath, [row.manufacturer, row.modelName].filter(Boolean).join(" "),
                  row.houseSymbol && SYMBOL_LABEL[row.houseSymbol],
                  row.hidden && "Hidden by the filter"].filter(Boolean).join(" · ")}
              </span>
              <span className="block text-sm">
                {CATEGORY_LABEL[row.category]}
                {category && (category === row.category
                  ? " · Unchanged"
                  : <strong className="font-medium text-accent-text"> → {CATEGORY_LABEL[category]}</strong>)}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}
