import type { Metadata } from "next";
import Link from "next/link";
import { Package, Plus, ShoppingCart } from "lucide-react";
import { requireSessionPage } from "@/server/auth/session";
import { Badge, EmptyState, Panel, StatusDot, buttonClasses, cn } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { pageContext } from "@/server/queries/settings/household";
import { listSupplies, type SupplyListRow } from "@/server/queries/inventory/list";
import { applySupplyFilter, filterCounts, matchesQuery, supplyLotHref, EXPIRY_HORIZON_DAYS, type SupplyLotClue } from "@/features/inventory/filter";
import {
  KIT_RULE_TEXT,
  isSupplyFilter,
  type SupplyFilter,
} from "@/features/inventory/labels";
import { stockDisplay } from "@/features/inventory/units";
import { SuppliesFilters } from "./SuppliesFilters";

export const metadata: Metadata = { title: "Supplies" };

/**
 * `/supplies` — what is in stock and what to buy.
 *
 * The reorder verdict on every row comes from `reorderSuggestions`, not from a threshold compared
 * here: the list, the shopping list and the completion form must agree about what "low" means, and
 * there is exactly one implementation of that.
 */
export default async function SuppliesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireSessionPage("/supplies");
  const params = await searchParams;
  const rawFilter = firstValue(params["filter"]);
  const filter: SupplyFilter = isSupplyFilter(rawFilter) ? rawFilter : "all";
  const query = firstValue(params["q"]) ?? "";

  const { db, household, today } = pageContext();
  const result = listSupplies(db, { today, horizonDays: household.reorderHorizonDays });
  const counts = filterCounts(result.rows, today, result.expiryHorizonEnd);
  const rows = applySupplyFilter(result.rows, {
    filter,
    query,
    today,
    expiryHorizonEnd: result.expiryHorizonEnd,
  });

  const matchesElsewhere = rows.length === 0 && filter !== "all" && query !== "" &&
    result.rows.some(row => matchesQuery(row, query));

  return (
    <PageScroll>
      <PageHeader
        eyebrow="Household"
        title="Supplies"
        description={`Check what’s on hand and what to buy for the next ${household.reorderHorizonDays} days.`}
        actions={
          <>
            <Link href="/supplies/shopping" className={buttonClasses({ variant: "secondary" })}>
              <ShoppingCart aria-hidden="true" className="size-4" />
              Shopping list
            </Link>
            <Link href="/supplies/new" className={buttonClasses({ variant: "primary" })}>
              <Plus aria-hidden="true" className="size-4" />
              Add an item
            </Link>
          </>
        }
      >
        {result.isEmpty ? null : <SuppliesFilters counts={counts} filter={filter} />}
      </PageHeader>

      {result.isEmpty ? (
        <EmptyState
          icon={<Package />}
          title="No supplies tracked yet"
          description="Add something you replace or use up, such as a filter or a light bulb."
        />
      ) : rows.length === 0 ? (
        <Panel>
          <EmptyState
            icon={<Package />}
            title={
              query ? `No item matches “${query}”`
                : filter === "low" ? "Nothing to buy"
                  : filter === "expiring" ? "No supplies expiring soon" : "No kits found"
            }
            description={
              matchesElsewhere ? "Matching items are available in Everything."
                : query !== "" ? "Try an item name, batch code, product code, shelf or equipment name." : filter === "low"
                ? "The current stock covers the household’s planned needs."
                : filter === "expiring"
                  ? `No lot expires within ${EXPIRY_HORIZON_DAYS} days.`
                  : "Try another filter, or clear the search."
            }
            actions={
              <Link
                href={matchesElsewhere ? `/supplies?${new URLSearchParams({ q: query })}` : "/supplies"}
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                {matchesElsewhere ? "Search all supplies" : "Show all supplies"}
              </Link>
            }
          />
        </Panel>
      ) : (
        <Panel
          flush
          title={`${rows.length === result.rows.length ? rows.length : `${rows.length} of ${result.rows.length}`} ${result.rows.length === 1 ? "item" : "items"}`}
          subtitle={filter === "kits" ? KIT_RULE_TEXT : undefined}
        >
          <SuppliesList rows={rows} today={today} />
        </Panel>
      )}

      {rows.some(row => row.onHandMilli < 0) && (
        <p className="text-xs leading-5 text-ink-3">A negative balance means the records and shelf disagree. Open the item and choose Count stock to record what’s there.</p>
      )}
    </PageScroll>
  );
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * A list of links rather than a `DataTable`: the whole row navigates, and the on-hand cell carries
 * a status glyph plus a reason sentence that no single-value cell renderer would fit.
 */
function SuppliesList({ rows, today }: {
  rows: readonly (SupplyListRow & { matchedLot: SupplyLotClue | null; matchReason: string | null })[]; today: string;
}) {
  return (
    <ul className="flex list-none flex-col">
      {rows.map((row) => {
        const stock = stockDisplay(row.onHandMilli, row.unit, row.isKit, row.reorderThresholdMilli);
        const lot = row.matchedLot;
        const details = lot ? [`Lot ${lot.label}`, row.matchReason].filter(Boolean).join(" · ")
          : row.matchReason ?? describe(row);
        const dot =
          stock.tone === "negative"
            ? { kind: "overdue" as const, label: "Ledger and shelf disagree" }
            : stock.tone === "empty"
              ? { kind: "blocked" as const, label: "None on hand" }
              : stock.tone === "low"
                ? { kind: "due" as const, label: "Below the threshold" }
                : { kind: "ok" as const, label: "In stock" };
        return (
          <li key={row.partId} className="border-b border-line last:border-b-0">
            <Link
              href={supplyLotHref(row.partId, lot?.id ?? null)}
              prefetch={false}
              className={cn(
                "flex min-h-16 flex-col gap-1.5 px-4 py-3 transition-colors duration-100",
                "hover:bg-surface-2 sm:flex-row sm:items-center sm:gap-4",
                "outline-none focus-visible:bg-surface-2 focus-visible:outline-2",
                "focus-visible:-outline-offset-2 focus-visible:outline-ring",
              )}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-ink">{row.name}</span>
                  {row.isKit ? (
                    <Badge tone="neutral" size="sm">
                      Kit of {row.componentCount}
                    </Badge>
                  ) : null}
                  {row.stocked ? null : (
                    <Badge tone="neutral" size="sm">
                      Parts list only
                    </Badge>
                  )}
                  {lot || row.earliestExpiry === null ? null : row.earliestExpiry <= today ? (
                    <Badge tone="overdue" size="sm">
                      Expired {row.earliestExpiry}
                    </Badge>
                  ) : (
                    <Badge tone="due" size="sm">
                      Expires {row.earliestExpiry}
                    </Badge>
                  )}
                </span>
                {details && <span className="text-xs leading-5 text-ink-3 [overflow-wrap:anywhere]">{details}</span>}
                {row.suggest && row.reason !== null ? (
                  <span className="text-xs leading-5 font-medium text-due">{row.reason}</span>
                ) : null}
              </span>

              <span className="flex shrink-0 items-center gap-4 sm:w-64 sm:justify-end">
                {!lot && row.trackingMode === "estimated" && row.openLotEstimatePct !== null ? (
                  <span className="vh-tnum text-xs text-ink-3">
                    {row.openLotEstimatePct} % in the open one
                  </span>
                ) : null}
                {row.leadTimeDays !== null && row.suggest ? (
                  <span className="vh-tnum hidden text-xs text-ink-3 md:inline">
                    {row.leadTimeDays} d lead
                  </span>
                ) : null}
                {(row.stocked || row.onHandMilli !== 0) && (
                  <span className="flex items-center gap-1.5">
                    {(stock.tone !== "empty" || row.suggest) && <StatusDot kind={dot.kind} label={dot.label} />}
                    <span className="vh-tnum text-sm font-semibold text-ink">{lot ? "Total stock " : ""}{stock.label}</span>
                  </span>
                )}
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function describe(row: SupplyListRow): string | null {
  const summary = (label: string, names: readonly string[]) => names.length
    ? `${label} ${names.slice(0, 2).join(", ")}${names.length > 2 ? ` +${names.length - 2} more` : ""}`
    : null;
  const parts = [
    row.spec,
    [row.manufacturer, row.productCode].filter(Boolean).join(" ") || null,
    row.storagePlaceName,
    summary("Used by", row.usedByAssetNames),
    summary("Planned for", row.plannedAssetNames),
    summary("Fit records for", row.compatibleAssetNames),
  ].filter((value): value is string => value !== null && value !== "");
  return parts.length === 0 ? null : parts.join(" · ");
}
