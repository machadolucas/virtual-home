import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, CheckCircle2, ExternalLink } from "lucide-react";
import { requireSessionPage } from "@/server/auth/session";
import { Badge, EmptyState, Panel, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { pageContext } from "@/server/queries/settings/household";
import { listStoragePlaces } from "@/server/queries/inventory/list";
import { readShoppingList, shoppingListAsText, shoppingPackLabel, shoppingRequestOptions } from "@/server/queries/inventory/shopping";
import { formatQuantity } from "@/features/inventory/units";
import { ShoppingRequestHost, ShoppingRequestButton } from "./ShoppingRequestEditor";
import { CopyAsText } from "./CopyAsText";
import { RecordArrivalButton, ShoppingReceiptHost } from "./ShoppingReceipt";

export const metadata: Metadata = { title: "Shopping list" };

/**
 * `/supplies/shopping` — the reorder suggestions, grouped by supplier.
 *
 * There is no purchasing here and there is not going to be: no basket, no supplier API, no stored
 * card. The output is a list you read in a shop or paste into an order form. Stock only ever
 * changes when somebody records that goods arrived.
 */
export default async function ShoppingListPage() {
  const session = await requireSessionPage("/supplies/shopping");
  const { db, household, today } = pageContext();
  const list = readShoppingList(db, { today, horizonDays: household.reorderHorizonDays });
  const text = shoppingListAsText(list);
  const options = shoppingRequestOptions(db);
  const storagePlaces = list.lineCount === 0 ? [] : listStoragePlaces(db).map((place) => ({
    value: place.id,
    label: place.name,
  }));

  return (
    <PageScroll>
      <ShoppingRequestHost accountId={session.user.id} options={options}>
        <PageHeader
          eyebrow="Supplies"
          title="Shopping list"
          description={`One-time requests and supplies to restock for the next ${household.reorderHorizonDays} days.`}
          actions={<>
            {options.length > 0 ? <ShoppingRequestButton /> : <Link href="/supplies/new" className={buttonClasses({ variant: "primary" })}>Add a supply</Link>}
            <Link href="/supplies" className={buttonClasses({ variant: "secondary" })}>
              <ArrowLeft aria-hidden="true" className="size-4" />
              All supplies
            </Link>
          </>}
        />

        <ShoppingReceiptHost accountId={session.user.id} today={today} storagePlaces={storagePlaces}>
          {list.lineCount === 0 ? (
            <EmptyState
              icon={<CheckCircle2 />}
              title="Nothing to buy"
              description={`There are no one-time requests or stock shortages in the next ${household.reorderHorizonDays} days.`}
            />
          ) : (
            <>
              <CopyAsText text={text} />
              {list.groups.map((group) => (
                <Panel
                  key={group.supplierName ?? "__none"}
                  flush
                  title={group.supplierName ?? "No supplier on file"}
                  subtitle={`${group.lines.length} ${group.lines.length === 1 ? "item" : "items"}`}
                >
                  <ul className="flex list-none flex-col">
                    {group.lines.map((line) => (
                      <li
                        key={line.partId}
                        className="flex flex-col gap-1.5 border-b border-line px-4 py-3 last:border-b-0 sm:flex-row sm:items-start sm:gap-4"
                      >
                        <span className="vh-tnum w-28 shrink-0 text-sm font-semibold text-ink">
                          {formatQuantity(
                            line.suggestion.suggestedOrderMilli,
                            line.suggestion.unit,
                            line.suggestion.isKit,
                          )}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex flex-wrap items-center gap-2">
                            <Link
                              href={`/supplies/${line.partId}`}
                              className="text-sm font-medium text-accent-text underline decoration-line-strong underline-offset-2 hover:decoration-current"
                            >
                              {line.partName}
                            </Link>
                            {line.packsNeeded === null ? null : (
                              <Badge tone="neutral" size="sm">{shoppingPackLabel(line)}</Badge>
                            )}
                          </span>
                          {line.spec && <span className="break-words text-sm text-ink-2">{line.spec}</span>}
                          <span className="text-xs leading-5 text-ink-3">
                            {line.suggestion.reason}
                          </span>
                          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-3">
                            {[line.manufacturer, line.productCode].filter(Boolean).length > 0 ? (
                              <span className="font-mono">
                                {[line.manufacturer, line.productCode].filter(Boolean).join(" ")}
                              </span>
                            ) : null}
                            {line.supplierSku === null ? null : (
                              <span className="font-mono">SKU {line.supplierSku}</span>
                            )}
                            {line.lastPriceCents === null ? null : (
                              <span className="vh-tnum">
                                Last paid {(line.lastPriceCents / 100).toFixed(2)} {line.currency ?? "EUR"} per {line.suggestion.isKit ? "kit" : line.suggestion.unit === "pcs" ? "piece" : line.suggestion.unit}
                              </span>
                            )}
                            {line.url === null ? null : (
                              <a
                                href={line.url}
                                target="_blank"
                                rel="noreferrer noopener"
                                className="inline-flex items-center gap-1 text-accent-text underline underline-offset-2"
                              >
                                Supplier page
                                <ExternalLink aria-hidden="true" className="size-3" />
                              </a>
                            )}
                          </span>
                        </span>
                        <div className="flex flex-wrap items-center gap-1">
                          {line.suggestion.request && <ShoppingRequestButton partId={line.partId} edit />}
                          {line.receipt ? (
                            <RecordArrivalButton line={{
                              partId: line.partId,
                              partName: line.partName,
                              unit: line.suggestion.unit,
                              isKit: line.suggestion.isKit,
                              trackingMode: line.receipt.trackingMode,
                              tracksLots: line.receipt.tracksLots,
                              lots: line.receipt.lots,
                              request: line.suggestion.request,
                              arrival: {
                                suggestedQtyMilli: line.suggestion.suggestedOrderMilli,
                                packQtyMilli: line.packQtyMilli,
                                packsNeeded: line.packsNeeded,
                                supplierName: group.supplierName,
                                supplierSku: line.supplierSku,
                                defaultStoragePlaceId: line.receipt.defaultStoragePlaceId,
                              },
                            }} />
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                </Panel>
              ))}
            </>
          )}
        </ShoppingReceiptHost>
      </ShoppingRequestHost>
    </PageScroll>
  );
}
