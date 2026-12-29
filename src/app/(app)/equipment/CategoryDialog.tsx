import { useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import { ASSET_CATEGORIES, type AssetCategory } from "@/db/schema";
import { CATEGORY_LABEL } from "@/features/assets/labels";
import { suggestedHouseCategory } from "@/features/assets/houseSymbols";
import { duplicateReferences } from "@/features/projects/routeReferences";
import { searchTerms } from "@/features/search/terms";
import { SYMBOL_LABEL } from "@/house/model/placementSymbols";
import { useAction } from "@/features/settings/actionClient";
import { bulkCategorizeEquipment } from "@/server/actions/assets/bulk";
import type { EquipmentListRow } from "@/server/queries/assets/list";
import { Button, Checkbox, Dialog, Field, Select } from "@/ui";
import { SystemSaveGuard } from "./systems/SystemSaveGuard";

export type CategoryReview = Pick<EquipmentListRow,
  "id" | "name" | "locationId" | "locationPath" | "manufacturer" | "modelName" | "modelCode" | "productCode" |
  "category" | "updatedAtMs" | "houseSymbol" | "categoryReviewHash"
> & { hidden: boolean };

const changedMessage = "A selected record changed. Nothing was updated. Refresh the list to review the current details.";

function productLabel(row: CategoryReview) {
  const model = [...new Set([row.modelName, row.modelCode, row.productCode].filter(Boolean))].join(" · ");
  return [row.manufacturer, model].filter(Boolean).join(" ");
}

export function CategoryDialog({
  accountId, rows, returnFocusRef, onCancel, onSaved,
}: {
  accountId: string;
  rows: CategoryReview[];
  returnFocusRef: RefObject<HTMLElement | null>;
  onCancel: () => void;
  onSaved: (summary: string, ids: string[]) => void;
}) {
  const router = useRouter();
  const [suggested] = useState(() => suggestedHouseCategory(rows));
  const [category, setCategory] = useState<AssetCategory | "">(suggested ?? "");
  const [excluded, setExcluded] = useState(() => new Set<string>());
  const [references] = useState(() => duplicateReferences(rows, row => searchTerms(row.name).join(" ")));
  const included = rows.filter(row => !excluded.has(row.id));
  const count = category ? included.filter((row) => row.category !== category).length : 0;
  const hidden = included.filter((row) => row.hidden).length;
  const call = useAction(bulkCategorizeEquipment, {
    messages: {
      equipment_account_changed: "The signed-in account changed. Return to the original account before confirming.",
      equipment_changed: changedMessage,
    },
    keepUnconfirmedOn: ["equipment_account_changed", "unauthorized"],
    showErrorToast: false,
    onSuccess: result => onSaved(
      `${result.changedCount} ${result.changedCount === 1 ? "record" : "records"} moved to ${category && CATEGORY_LABEL[category]}.`,
      included.map(row => row.id),
    ),
  });

  const stale = call.error === changedMessage;
  function cancel() {
    if (call.pending) return;
    if (call.unconfirmed && !window.confirm("The save may have succeeded. Close without confirming it?")) return;
    onCancel();
    if (stale) router.refresh();
  }

  return (
    <>
    <SystemSaveGuard active={call.unconfirmed} />
    <Dialog
      open
      hideClose
      returnFocusRef={returnFocusRef}
      onOpenChange={(open) => { if (!open) cancel(); }}
      title="Change category"
      description={`${included.length} selected${hidden ? ` · ${hidden} hidden by the filter` : ""}${excluded.size ? ` · ${excluded.size} excluded` : ""}`}
      footer={
        <>
          {call.error && <p role="alert" className="w-full text-sm text-overdue">{call.error}</p>}
          {stale ? <Button className="min-h-11 md:min-h-9" onClick={cancel}>Refresh list</Button> : <>
            <Button className="min-h-11 md:min-h-9" variant="ghost" onClick={cancel} disabled={call.pending}>Cancel</Button>
            <Button
              className="min-h-11 md:min-h-9"
              variant="primary"
              loading={call.pending}
              disabled={!count}
              onClick={() => call.run({
                expectedAccountId: accountId,
                selection: included.map(({ id, category, updatedAtMs, houseSymbol, locationId, categoryReviewHash }) =>
                  ({ assetId: id, category, updatedAtMs, houseSymbol, locationId, categoryReviewHash })),
                category,
                requestId: call.idempotencyKey,
              })}
            >
              {call.unconfirmed ? "Confirm save" : count ? `Update ${count} ${count === 1 ? "record" : "records"}` : "Update category"}
            </Button>
          </>}
        </>
      }
    >
      <div className="space-y-3">
        <Field label="New category" help={category && category === suggested ? "Suggested from saved House symbols." : undefined}>
          {({ id }) => (
            <Select id={id} placeholder="Choose a category" value={category}
              disabled={call.pending || call.unconfirmed || stale}
              onValueChange={(value) => { call.reset(); setCategory(value as AssetCategory); }}
              options={ASSET_CATEGORIES.map((value) => ({ value, label: CATEGORY_LABEL[value] }))}
            />
          )}
        </Field>
        <p className="text-xs leading-5 text-ink-3">
          Locations, system memberships and Home Assistant links stay the same.
        </p>
        {category && count < included.length && (
          <p role="status" className="text-sm">{included.length - count} already in {CATEGORY_LABEL[category]}.</p>
        )}
        <ul aria-label="Review selected equipment" tabIndex={0}
          className="max-h-64 divide-y divide-line overflow-y-auto rounded-md border border-line focus-visible:outline-ring">
          {rows.map((row) => (
            <li key={row.id} className="px-3 py-2 [overflow-wrap:anywhere]">
              <Checkbox checked={!excluded.has(row.id)} disabled={call.pending || call.unconfirmed || stale}
                onCheckedChange={checked => {
                  call.reset();
                  setExcluded(previous => {
                    const next = new Set(previous);
                    if (checked === true) next.delete(row.id);
                    else next.add(row.id);
                    return next;
                  });
                }}
                label={<><span className="sr-only">Include </span>{row.name}
                  {references.has(row.id) && <span className="font-mono text-xs"> · {references.get(row.id)}</span>}
                </>}
                hint={<>
                  {[row.locationPath, productLabel(row),
                    row.houseSymbol && SYMBOL_LABEL[row.houseSymbol],
                    row.hidden && "Hidden by the filter"].filter(Boolean).join(" · ")}
                  <span className="block text-sm">
                    {CATEGORY_LABEL[row.category]}
                    {excluded.has(row.id) ? " · Excluded" : category && (category === row.category
                      ? " · Unchanged"
                      : <strong className="font-medium text-accent-text"> → {CATEGORY_LABEL[category]}</strong>)}
                  </span>
                </>}
              />
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
    </>
  );
}
