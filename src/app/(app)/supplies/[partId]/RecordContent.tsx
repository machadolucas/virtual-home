import type { PartUnit } from "@/db/schema";
import type { Route } from "next";
import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, ChevronDown, ExternalLink, Wrench } from "lucide-react";
import { requireSessionPage } from "@/server/auth/session";
import { Badge, EmptyState, Panel, buttonClasses } from "@/ui";
import { PageHeader, PageScroll } from "@/ui/shell";
import { getDb } from "@/db/client";
import { shelfBalancesOn } from "@/domain/inventory";
import { pageContext } from "@/server/queries/settings/household";
import { listPartOptions, listStoragePlaces } from "@/server/queries/inventory/list";
import { readPartDetail, readPartName, type LedgerEntry } from "@/server/queries/inventory/detail";
import { quantityUses } from "@/server/queries/inventory/quantityUses";
import {
  KIT_RULE_DETAIL,
  KIT_RULE_TEXT,
  STOCK_KIND_LABEL,
  STOCK_REASON_LABEL,
} from "@/features/inventory/labels";
import {
  TRACKING_MODE_HELP,
  TRACKING_MODE_LABEL,
  formatQuantity,
  formatSignedQuantity,
  stockDisplay,
} from "@/features/inventory/units";
import { equipmentHouseDestinations } from "@/server/queries/equipmentHouse";
import { suppliesPerUnit } from "@/server/queries/inventory/usage";
import { ASSET_STATUS_LABEL, CONSUMABLE_ROLE_LABEL } from "@/features/assets/labels";
import { ConsumablesEditor } from "../../equipment/[assetId]/ConsumablesEditor";
import type { PartFormInitial } from "../PartForm";
import { CorrectRow } from "./CorrectRow";
import {
  ArchiveToggle,
  KitContentsDialog,
  LotDialog,
  RemoveSupplierButton,
  SupplierDialog,
} from "./Editors";
import { emptyLot, emptySupplier } from "./drafts";
import { ShoppingRequestButton, ShoppingRequestHost } from "../shopping/ShoppingRequestEditor";
import { StockActions } from "./StockActions";
import { SupplyLots } from "./SupplyLots";
import { SupplyEditButton, SupplyEditContent, SupplyEditMode } from "./SupplyEditMode";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ partId: string }>;
}): Promise<Metadata> {
  const { partId } = await params;
  await requireSessionPage(`/supplies/${partId}`);
  return { title: readPartName(getDb().db, partId) ?? "Item not found" };
}

/**
 * `/supplies/[partId]` — one item: what it is, how much there is, and every movement that got it
 * to that number.
 *
 * The ledger is the point of this page. It is append-only, so the history is complete by
 * construction: a mistake shows as the original row *plus* its correction, and both stay visible.
 * That is the difference between a system you can audit and a number you have to trust.
 */
export default async function PartDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ partId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { partId } = await params;
  const session = await requireSessionPage(`/supplies/${partId}`);
  const query = await searchParams;
  const requestedLot = query.lot;
  const initialEditing = requestedLot === undefined && firstValue(query["edit"]) === "1";

  const { db, household, today } = pageContext();
  const detail = readPartDetail(db, partId, {
    today,
    horizonDays: household.reorderHorizonDays,
  });
  if (detail === null) return <p role="status">This record is unavailable. It may have been removed. Close this view to continue.</p>;
  const { part, stock, suggestion } = detail;
  const usage = Map.groupBy(detail.usage, row => row.assetId);
  const candidates = detail.compatibility.flatMap(row => row.active && row.assetId ? [row.assetId] : []);
  const mapDestinations = equipmentHouseDestinations(db, [...new Set([...candidates, ...usage.keys()])]);
  const savedLines = suppliesPerUnit(db, part.archivedAtMs === null ? candidates : []);
  const locatedLot = detail.lots.find(lot => lot.id === requestedLot);
  const { totalMilli: shelfMilli, lots: lotBalances } = shelfBalancesOn(db, part.id, today);
  const display = stockDisplay(
    shelfMilli,
    part.unit,
    part.isKit,
    part.reorderThresholdMilli,
  );
  const storagePlaceOptions = listStoragePlaces(db).map((place) => ({
    value: place.id,
    label: place.name,
    hint: place.locationName ?? undefined,
  }));
  const choices = listPartOptions(db);
  const partOptions = candidates.length ? choices.map(option => ({
    value: option.id, label: option.name, hint: option.spec ?? option.unit,
    unit: option.unit, trackingMode: option.trackingMode, isKit: option.isKit,
  })) : [];
  const componentOptions = choices
    .filter((option) => !option.isKit && option.id !== partId)
    .map((option) => ({
      value: option.id,
      label: option.name,
      hint: option.spec ?? option.unit,
    }));

  const openEstimateLot =
    part.trackingMode === "estimated"
      ? (detail.lots.find((lot) => lot.isOpen && (lot.initialQtyMilli ?? 0) > 0) ?? null)
      : null;

  return (
    <SupplyEditMode initialEditing={initialEditing}>
      <PageScroll>
        <PageHeader
          eyebrow="Supplies"
          title={part.name}
          description={
            [part.spec, part.dimensions, [part.manufacturer, part.productCode].filter(Boolean).join(" ")]
              .filter(Boolean)
              .join(" · ") || undefined
          }
          actions={
            <>
              <Link href="/supplies" className={buttonClasses({ variant: "secondary" })}>
                <ArrowLeft aria-hidden="true" className="size-4" />
                All supplies
              </Link>
              <SupplyEditButton />
            </>
          }
        >
          <div className="flex flex-wrap items-center gap-3">
            {(part.stockMode === "stocked" || shelfMilli !== 0) && <span className="flex items-baseline gap-2">
              <span className="vh-tnum text-2xl font-semibold tracking-[-0.02em] text-ink">
                {display.label}
              </span>
              <span className="text-xs text-ink-3">on hand</span>
            </span>}
            {display.tone === "negative" ? (
              <Badge tone="overdue">Check the shelf count</Badge>
            ) : suggestion?.suggest ? (
              <Badge tone="due">On the shopping list</Badge>
            ) : display.tone === "low" ? (
              <Badge tone="neutral">Below reorder threshold</Badge>
            ) : null}
            {part.isKit ? <Badge tone="neutral">{part.stockMode === "stocked" ? "Kit" : "Parts list only"}</Badge> : null}
            {part.archivedAtMs === null ? null : <Badge tone="neutral">Archived</Badge>}
            {stock.onHandMilli !== shelfMilli ? (
              <Badge tone="neutral">
                {formatQuantity(stock.onHandMilli - shelfMilli, part.unit, part.isKit)}{" "}
                {stock.onHandMilli > shelfMilli ? "due in after today" : "in future-dated movements"}
              </Badge>
            ) : null}
          </div>
        </PageHeader>

        {requestedLot !== undefined && !locatedLot && (
          <p role="status" className="text-sm text-ink-2">The linked lot is unavailable for this supply.</p>
        )}
        <SupplyEditContent
          form={{
            initial: toFormInitial(detail),
            uses: quantityUses(db, part.id),
            storagePlaces: storagePlaceOptions,
            componentOptions,
            assetOptions: [],
          }}
        >
          <Panel title="Update stock">
            <StockActions
              accountId={session.user.id}
              request={suggestion?.request ?? null}
              partId={part.id}
              partName={part.name}
              unit={part.unit}
              isKit={part.isKit}
              trackingMode={part.trackingMode}
              tracksLots={part.tracksLots}
              shelfMilli={shelfMilli}
              defaultStoragePlaceId={part.defaultStoragePlaceId}
              componentCount={detail.components.length}
              storagePlaces={storagePlaceOptions.map((place) => ({
                value: place.value,
                label: place.label,
              }))}
              lots={detail.lots.map((lot) => ({
                value: lot.id,
                label: lot.label,
                balanceMilli: lotBalances.get(lot.id) ?? 0,
                hint: lot.expiresOn === null ? undefined : `expires ${lot.expiresOn}`,
              }))}
              estimateLot={
                openEstimateLot === null
                  ? null
                  : {
                      id: openEstimateLot.id,
                      label: openEstimateLot.label,
                      estimatePct: openEstimateLot.estimatePct,
                      updatedAtMs: openEstimateLot.updatedAtMs,
                    }
              }
              undoableGroups={detail.undoableExplodeGroups}
              today={today}
            />
            {suggestion && <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3">
              <ShoppingRequestHost accountId={session.user.id} options={[{
                id: part.id, name: part.name, spec: part.spec, productCode: part.productCode,
                trackingMode: part.trackingMode, unit: part.unit, isKit: part.isKit,
                remainingMilli: suggestion.request?.remainingMilli ?? null, version: suggestion.request?.version ?? null,
              }]}>
                {suggestion.request && <span className="text-sm">Requested for Shopping: {formatQuantity(suggestion.request.remainingMilli, part.unit, part.isKit)}</span>}
                <ShoppingRequestButton partId={part.id} edit={Boolean(suggestion.request)} />
              </ShoppingRequestHost>
              {suggestion.suggest && <Link href="/supplies/shopping" className="text-sm text-accent-text underline">View shopping list</Link>}
            </div>}
          </Panel>

          <SupplyDisclosure title="Stock details" summary={[
            detail.storagePlaceName, TRACKING_MODE_LABEL[part.trackingMode], part.notes ? "Note saved" : null,
          ].filter(Boolean).join(" · ")}>
            <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
              <Detail term="Counting" value={TRACKING_MODE_LABEL[part.trackingMode]}>
                {TRACKING_MODE_HELP[part.trackingMode]}
              </Detail>
              <Detail term="Unit" value={part.unit} />
              <Detail
                term="Reorder threshold"
                value={
                  part.reorderThresholdMilli === null
                    ? "Not set"
                    : formatQuantity(part.reorderThresholdMilli, part.unit, part.isKit)
                }
              >
                {part.reorderThresholdMilli === null
                  ? "You can still request this item once or buy it for upcoming work."
                  : undefined}
              </Detail>
              <Detail
                term="Reorder target"
                value={
                  part.reorderTargetMilli === null
                    ? "Not set"
                    : formatQuantity(part.reorderTargetMilli, part.unit, part.isKit)
                }
              />
              <Detail
                term="Lead time"
                value={part.leadTimeDays === null ? "Not set" : `${part.leadTimeDays} days`}
              />
              <Detail
                term="Where it lives"
                value={detail.storagePlaceName ?? "No fixed place"}
              />
              <Detail
                term="Lots"
                value={part.tracksLots ? "Tracked individually" : "Not tracked"}
              />
              <Detail
                term="Stocked"
                value={part.stockMode === "stocked" ? "Yes" : "Parts list only"}
              >
                {part.stockMode === "stocked"
                  ? undefined
                  : "This kit is a description of what belongs together. It never carries stock and never appears on the shopping list."}
              </Detail>
            </dl>
            {part.notes === null ? null : (
              <p className="mt-4 max-w-prose whitespace-pre-line border-t border-line pt-4 text-sm leading-6 text-ink-2">
                {part.notes}
              </p>
            )}
          </SupplyDisclosure>

          {suggestion === null ? null : (
            <SupplyDisclosure
              title="Shopping outlook"
              summary={suggestion.suggest
                ? `Buy ${formatQuantity(suggestion.suggestedOrderMilli, part.unit, part.isKit)}`
                : `No purchase suggested in the next ${household.reorderHorizonDays} days`}
            >
              <p className="text-sm leading-6 text-ink-2">{suggestion.reason}</p>
              <dl className="mt-4 grid gap-x-8 gap-y-3 sm:grid-cols-3">
                <Detail
                  term="On hand"
                  value={formatQuantity(suggestion.onHandMilli, part.unit, part.isKit)}
                />
                <Detail
                  term="Scheduled tasks need"
                  value={formatQuantity(suggestion.expectedDemandMilli, part.unit, part.isKit)}
                />
                <Detail
                  term="Left after them"
                  value={formatQuantity(suggestion.projectedBalanceMilli, part.unit, part.isKit)}
                />
              </dl>
              {suggestion.demandSources.length === 0 ? (
                <p className="mt-4 text-sm text-ink-3">
                  No open task in the horizon expects to use this.
                </p>
              ) : (
                <ul aria-label="Tasks using this supply" className="mt-4 divide-y divide-line border-t border-line">
                  {suggestion.demandSources.map((source) => (
                    <li key={source.occurrenceId}>
                      <Link href={`/tasks/${source.occurrenceId}`} prefetch={false} scroll={false}
                        className="group flex min-h-11 items-center gap-3 py-2 text-sm">
                        <span className="min-w-0 flex-1">
                          <span className="block text-accent-text group-hover:underline [overflow-wrap:anywhere]">{source.title}</span>
                          <span className="vh-tnum text-xs text-ink-3">Due {source.dueDate}</span>
                        </span>
                        <span className="flex flex-col items-end gap-1">
                          <span className="vh-tnum font-medium text-ink">
                            {formatQuantity(source.qtyMilli, part.unit, part.isKit)}
                          </span>
                          {!source.isRequired && <Badge tone="neutral" size="sm">Optional</Badge>}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </SupplyDisclosure>
          )}

          {part.isKit ? (
            <Panel
              title="What is in the kit"
              subtitle={KIT_RULE_TEXT}
              actions={
                <KitContentsDialog
                  partId={part.id}
                  componentOptions={componentOptions}
                  initial={detail.components.map((component) => ({
                    componentPartId: component.partId,
                    qty: String(component.qtyMilli / 1000),
                  }))}
                />
              }
            >
              <p className="mb-4 max-w-prose text-sm leading-6 text-ink-2">{KIT_RULE_DETAIL}</p>
              {detail.components.length === 0 ? (
                <p className="text-sm text-ink-3">
                  Nothing listed yet, so this kit cannot be opened.
                </p>
              ) : (
                <ul className="flex list-none flex-col gap-2">
                  {detail.components.map((component) => (
                    <li key={component.partId} className="flex flex-wrap items-baseline gap-x-3">
                      <span className="vh-tnum w-16 text-sm font-medium text-ink">
                        {formatQuantity(component.qtyMilli, component.unit)}
                      </span>
                      <Link
                        href={`/supplies/${component.partId}`}
                        className="text-sm text-accent-text underline decoration-line-strong underline-offset-2 hover:decoration-current"
                      >
                        {component.name}
                      </Link>
                      <span className="vh-tnum text-xs text-ink-3">
                        {formatQuantity(component.onHandMilli, component.unit)} on hand
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          ) : null}

          {detail.memberOfKits.length === 0 ? null : (
            <Panel
              title="Comes in a kit"
              subtitle="Opening one of these moves its contents onto this item."
            >
              <ul className="flex list-none flex-col gap-2">
                {detail.memberOfKits.map((kit) => (
                  <li key={kit.partId} className="flex flex-wrap items-baseline gap-x-3 text-sm">
                    <Link
                      href={`/supplies/${kit.partId}`}
                      className="font-medium text-accent-text underline decoration-line-strong underline-offset-2 hover:decoration-current"
                    >
                      {kit.name}
                    </Link>
                    <span className="text-ink-2">
                      contains {formatQuantity(kit.qtyMilli, part.unit)}
                    </span>
                    <span className="vh-tnum text-xs text-ink-3">
                      {formatQuantity(kit.onHandMilli, "pcs", true)} sealed
                    </span>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          {part.tracksLots || detail.lots.length > 0 ? (
            <Panel
              title="Lots"
              subtitle={part.tracksLots ? "One row per container or batch, so an expiry belongs to the thing that expires." : "Previously recorded lots. Lot tracking is turned off."}
              actions={part.tracksLots && (
                <LotDialog
                  partId={part.id}
                  unit={part.unit}
                  needsInitialQty={part.trackingMode === "estimated"}
                  storagePlaces={storagePlaceOptions}
                  initial={emptyLot()}
                  triggerLabel="Add a lot"
                />
              )}
            >
              {detail.lots.length === 0 ? (
                <p className="text-sm text-ink-3">
                  No lots recorded. Add one when you buy a container whose date or opened state
                  matters.
                </p>
              ) : (
                <SupplyLots selectedId={locatedLot?.id}>
                  {detail.lots.map((lot) => (
                    <li key={lot.id} data-lot-id={lot.id} aria-label={`Lot ${lot.label}`} tabIndex={-1}
                      data-record-initial-focus={locatedLot?.id === lot.id ? "" : undefined}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 data-[record-initial-focus]:bg-accent-soft focus-visible:outline-2 focus-visible:outline-ring">
                      <span className="min-w-0 text-sm font-medium text-ink [overflow-wrap:anywhere]">
                        {locatedLot?.id === lot.id && <span className="block text-xs font-normal text-ink-2">{part.name}</span>}
                        {lot.label}
                      </span>
                      {lot.isOpen ? <Badge tone="accent" size="sm">Open</Badge> : null}
                      {lot.expiresOn === null ? null : lot.expiresOn <= today ? (
                        <Badge tone="overdue" size="sm">Expired {lot.expiresOn}</Badge>
                      ) : (
                        <Badge tone="neutral" size="sm">Expires {lot.expiresOn}</Badge>
                      )}
                      {lot.estimatePct === null ? null : (
                        <span className="vh-tnum text-xs text-ink-2">
                          {lot.estimatePct} % left
                        </span>
                      )}
                      {lot.initialQtyMilli === null ? null : (
                        <span className="vh-tnum text-xs text-ink-3">
                          full size {formatQuantity(lot.initialQtyMilli, part.unit)}
                        </span>
                      )}
                      {lot.openedOn === null ? null : (
                        <span className="vh-tnum text-xs text-ink-3">opened {lot.openedOn}</span>
                      )}
                      {part.tracksLots && <span className="ml-auto">
                        <LotDialog
                          partId={part.id}
                          unit={part.unit}
                          needsInitialQty={part.trackingMode === "estimated"}
                          storagePlaces={storagePlaceOptions}
                          triggerLabel={`Edit ${lot.label}`}
                          initial={{
                            lotId: lot.id,
                            label: lot.label,
                            storagePlaceId: lot.storagePlaceId ?? "",
                            purchasedOn: lot.purchasedOn ?? "",
                            expiresOn: lot.expiresOn ?? "",
                            openedOn: lot.openedOn ?? "",
                            initialQty:
                              lot.initialQtyMilli === null
                                ? ""
                                : String(lot.initialQtyMilli / 1000),
                            isOpen: lot.isOpen,
                            notes: lot.notes ?? "",
                          }}
                        />
                      </span>}
                    </li>
                  ))}
                </SupplyLots>
              )}
              {part.tracksLots && part.trackingMode === "estimated" && openEstimateLot === null ? (
                <p className="mt-3 text-sm text-due">
                  The estimate dial needs one open lot with its full size recorded. Add or open a
                  lot and set its size.
                </p>
              ) : null}
            </Panel>
          ) : null}

          <Panel
            title="Where you buy it"
            actions={
              <SupplierDialog
                partId={part.id}
                unit={part.unit}
                trackingMode={part.trackingMode}
                initial={emptySupplier()}
                triggerLabel="Add a supplier"
              />
            }
          >
            {detail.suppliers.length === 0 ? (
              <p className="text-sm text-ink-3">
                No supplier on file. The shopping list will still list this item, under &ldquo;no
                supplier on file&rdquo;.
              </p>
            ) : (
              <ul className="flex list-none flex-col divide-y divide-line">
                {detail.suppliers.map((supplier) => (
                  <li
                    key={supplier.id}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5"
                  >
                    <span className="text-sm font-medium text-ink">{supplier.supplierName}</span>
                    {supplier.isPreferred ? (
                      <Badge tone="accent" size="sm">
                        Usual
                      </Badge>
                    ) : null}
                    {supplier.supplierSku === null ? null : (
                      <span className="font-mono text-xs text-ink-3">{supplier.supplierSku}</span>
                    )}
                    {supplier.lastPriceCents === null ? null : (
                      <span className="vh-tnum text-xs text-ink-2">
                        {(supplier.lastPriceCents / 100).toFixed(2)} {supplier.currency ?? "EUR"}
                      </span>
                    )}
                    {supplier.packQtyMilli === null ? null : (
                      <span className="vh-tnum text-xs text-ink-3">
                        pack of {formatQuantity(supplier.packQtyMilli, part.unit, part.isKit)}
                      </span>
                    )}
                    {supplier.url === null ? null : (
                      <a
                        href={supplier.url}
                        target="_blank"
                        rel="noreferrer noopener"
                        className="inline-flex items-center gap-1 text-xs text-accent-text underline underline-offset-2"
                      >
                        Open
                        <ExternalLink aria-hidden="true" className="size-3" />
                      </a>
                    )}
                    <span className="ml-auto flex items-center gap-1">
                      <SupplierDialog
                        partId={part.id}
                        unit={part.unit}
                        trackingMode={part.trackingMode}
                        triggerLabel={`Edit ${supplier.supplierName}`}
                        initial={{
                          supplierId: supplier.id,
                          supplierName: supplier.supplierName,
                          supplierSku: supplier.supplierSku ?? "",
                          url: supplier.url ?? "",
                          lastPrice:
                            supplier.lastPriceCents === null
                              ? ""
                              : (supplier.lastPriceCents / 100).toFixed(2),
                          currency: supplier.currency ?? "EUR",
                          packQty:
                            supplier.packQtyMilli === null
                              ? ""
                              : String(supplier.packQtyMilli / 1000),
                          leadTimeDays:
                            supplier.leadTimeDays === null ? "" : String(supplier.leadTimeDays),
                          isPreferred: supplier.isPreferred,
                          note: supplier.note ?? "",
                        }}
                      />
                      <RemoveSupplierButton
                        partId={part.id}
                        supplierId={supplier.id}
                        supplierName={supplier.supplierName}
                      />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          {usage.size > 0 && <Panel title="Used by equipment"
            subtitle="Saved amounts for one change. Open a unit to review its maintenance supplies.">
            <ul className="divide-y divide-line">
              {Array.from(usage, ([assetId, rows]) => {
                const unit = rows[0]!;
                const target = mapDestinations.get(assetId);
                return <li key={assetId} className="flex flex-wrap items-center justify-between gap-2 py-2 [overflow-wrap:anywhere]">
                  <div className="min-w-0">
                    <Link href={`/equipment/${assetId}?tab=maintenance`}
                      className="text-sm font-medium text-accent-text underline underline-offset-2">{unit.name}</Link>
                    {unit.status === "planned" && <Badge className="ml-2" tone="neutral" size="sm">Planned</Badge>}
                    {unit.locationName && <p className="text-xs text-ink-3">{unit.locationName}</p>}
                    {rows.map(row => <p key={row.id} className="vh-tnum text-sm text-ink-2">
                      {CONSUMABLE_ROLE_LABEL[row.role]} · {formatQuantity(row.qtyMilli, part.unit, part.isKit)} per change
                    </p>)}
                  </div>
                  {target && <Link href={target.href as Route}
                    className="inline-flex min-h-11 items-center text-xs text-accent-text underline underline-offset-2">
                    {target.label}<span className="sr-only"> for {unit.name}</span>
                  </Link>}
                </li>;
              })}
            </ul>
          </Panel>}

          <Panel title="What it fits" subtitle="Fit records describe compatibility. Only a saved amount sets up a supply for maintenance.">
            {detail.compatibility.length === 0 ? (
              <p className="text-sm text-ink-3">
                No fit records.
              </p>
            ) : (
              <ul className="flex list-none flex-col gap-2">
                {detail.compatibility.map((entry) => {
                  const destination = entry.assetId && !usage.has(entry.assetId) ? mapDestinations.get(entry.assetId) : undefined;
                  return (
                    <li key={entry.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      {entry.assetId === null ? (
                        <span className="text-sm font-medium text-ink">{entry.label}</span>
                      ) : (
                        <Link
                          href={`/equipment/${entry.assetId}`}
                          className="text-sm font-medium text-accent-text underline decoration-line-strong underline-offset-2 hover:decoration-current"
                        >
                          {entry.label}
                        </Link>
                      )}
                      {entry.locationName === null ? null : (
                        <span className="text-xs text-ink-3">{entry.locationName}</span>
                      )}
                      {entry.status && !entry.active && <Badge tone="neutral" size="sm">
                        {entry.replacedByAssetId ? "Replaced" : ASSET_STATUS_LABEL[entry.status]}
                      </Badge>}
                      <Badge
                        tone={entry.confidence === "confirmed" ? "ok" : "neutral"}
                        size="sm"
                      >
                        {entry.confidence === "confirmed"
                          ? "Confirmed — it has been fitted"
                          : entry.confidence === "likely"
                            ? "Likely — the specification matches"
                            : "Unverified"}
                      </Badge>
                      {entry.assetId && entry.active && part.archivedAtMs === null &&
                        <ConsumablesEditor assetId={entry.assetId} accountId={session.user.id}
                          initial={savedLines.get(entry.assetId) ?? []} partOptions={partOptions}
                          fromFit={{ fitId: entry.id, partId, partName: part.name, unitName: entry.label }} />}
                      {entry.note && <p className="w-full whitespace-pre-wrap text-xs text-ink-2 [overflow-wrap:anywhere]">{entry.note}</p>}
                      {destination && (
                        <Link
                          href={destination.href as Route}
                          className="inline-flex items-center gap-1 text-xs text-accent-text underline underline-offset-2"
                        >
                          <Wrench aria-hidden="true" className="size-3" />
                          {destination.label}
                        </Link>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>

          <Panel
            flush
            title="Every movement"
            subtitle="Append-only: a mistake appears as the original plus its correction, and both stay."
            footer={`${detail.ledger.length} movement(s) shown, newest first. Future movements are excluded from today’s shelf balance.`}
          >
            {detail.ledger.length === 0 ? (
              <div className="p-4">
                <EmptyState
                  title="Nothing has moved yet"
                  description="Record a purchase, use or a count to update this item’s stock."
                  note="Completing a task that uses this item also writes a row, attributed to the task."
                />
              </div>
            ) : (
              <div className="w-full overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <caption className="sr-only">
                    Stock movements for {part.name}, newest first
                  </caption>
                  <thead>
                    <tr className="border-b border-line">
                      <th scope="col" className="bg-surface-2 px-3 py-2 text-xs font-medium text-ink-3">
                        When
                      </th>
                      <th scope="col" className="bg-surface-2 px-3 py-2 text-right text-xs font-medium text-ink-3">
                        Amount
                      </th>
                      <th scope="col" className="bg-surface-2 px-3 py-2 text-xs font-medium text-ink-3">
                        What happened
                      </th>
                      <th scope="col" className="hidden bg-surface-2 px-3 py-2 text-xs font-medium text-ink-3 md:table-cell">
                        Who
                      </th>
                      <th scope="col" className="bg-surface-2 px-3 py-2 text-right text-xs font-medium text-ink-3">
                        <span className="sr-only">Correct</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.ledger.map((row) => (
                      <tr key={row.id} className="border-b border-line/70 last:border-b-0">
                        <td className="vh-tnum px-3 py-2 align-top text-ink-2">
                          {row.occurredLocalDate}
                        </td>
                        <td
                          className={`vh-tnum px-3 py-2 align-top text-right font-medium ${row.qtyMilli < 0 ? "text-ink" : "text-ok"}`}
                        >
                          {formatSignedQuantity(row.qtyMilli, part.unit, part.isKit)}
                        </td>
                        <td className="px-3 py-2 align-top text-ink-2">
                          <span className="font-medium text-ink">
                            {STOCK_KIND_LABEL[row.kind]}
                          </span>{" "}
                          <span className="text-ink-3">— {row.kind === "consumption" && row.occurrenceId === null && row.completionId === null ? "household use" : STOCK_REASON_LABEL[row.reason]}</span>
                          {row.occurrenceId === null ? null : (
                            <span className="block text-xs text-ink-3">
                              Task: {row.occurrenceTitle ?? row.occurrenceId}
                            </span>
                          )}
                          {row.lotLabel === null ? null : (
                            <span className="block text-xs text-ink-3">Lot {row.lotLabel}</span>
                          )}
                          {row.storagePlaceName === null ? null : (
                            <span className="block text-xs text-ink-3">{row.storagePlaceName}</span>
                          )}
                          {row.notes === null ? null : (
                            <span className="block text-xs leading-5 text-ink-3">{movementNote(row, part.unit, part.isKit)}</span>
                          )}
                          {row.reversesTransactionId === null ? null : (
                            <Badge tone="neutral" size="sm" className="mt-1">
                              Corrects an earlier movement
                            </Badge>
                          )}
                          {row.reversedByTransactionId === null ? null : (
                            <Badge tone="neutral" size="sm" className="mt-1">
                              Already corrected
                            </Badge>
                          )}
                        </td>
                        <td className="hidden px-3 py-2 align-top text-ink-3 md:table-cell">
                          {row.actorName ?? "The system"}
                        </td>
                        <td className="px-3 py-2 align-top text-right">
                          {row.reversedByTransactionId === null ? (
                            <CorrectRow
                              partId={part.id}
                              transactionId={row.id}
                              qtyMilli={row.qtyMilli}
                              unit={part.unit}
                              isKit={part.isKit}
                              describe={`${STOCK_KIND_LABEL[row.kind]} on ${row.occurredLocalDate}`}
                            />
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          <div className="flex flex-wrap items-center gap-3">
            <ArchiveToggle
              partId={part.id}
              partName={part.name}
              archived={part.archivedAtMs !== null}
            />
            <span className="text-xs text-ink-3">
              Archiving hides the item from the lists and keeps every movement it ever had.
            </span>
          </div>
        </SupplyEditContent>
      </PageScroll>
    </SupplyEditMode>
  );
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function SupplyDisclosure({ title, summary, children }: {
  title: string;
  summary: string;
  children: React.ReactNode;
}) {
  return (
    <details className="group rounded-lg border border-line bg-surface shadow-panel">
      <summary className="flex min-h-12 cursor-pointer list-none items-center gap-3 rounded-lg px-4 py-2 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-4">
          <span className="text-sm font-semibold text-ink">{title}</span>
          <span className="text-xs leading-5 text-ink-2">{summary}</span>
        </span>
        <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-ink-3 group-open:rotate-180" />
      </summary>
      <div className="border-t border-line px-4 py-4">{children}</div>
    </details>
  );
}

function Detail({
  term,
  value,
  children,
}: {
  term: string;
  value: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs font-medium uppercase tracking-[0.06em] text-ink-3">{term}</dt>
      <dd className="text-sm text-ink">{value}</dd>
      {children === undefined ? null : (
        <dd className="max-w-prose text-xs leading-5 text-ink-3">{children}</dd>
      )}
    </div>
  );
}

function toFormInitial(detail: NonNullable<ReturnType<typeof readPartDetail>>): PartFormInitial {
  const { part } = detail;
  return {
    partId: part.id,
    name: part.name,
    spec: part.spec ?? "",
    dimensions: part.dimensions ?? "",
    manufacturer: part.manufacturer ?? "",
    productCode: part.productCode ?? "",
    ean: part.ean ?? "",
    trackingMode: part.trackingMode,
    unit: part.unit,
    isKit: part.isKit,
    stocked: part.stockMode === "stocked",
    reorderThreshold:
      part.reorderThresholdMilli === null ? "" : String(part.reorderThresholdMilli / 1000),
    reorderTarget: part.reorderTargetMilli === null ? "" : String(part.reorderTargetMilli / 1000),
    leadTimeDays: part.leadTimeDays === null ? "" : String(part.leadTimeDays),
    defaultStoragePlaceId: part.defaultStoragePlaceId ?? "",
    tracksLots: part.tracksLots,
    notes: part.notes ?? "",
    components: detail.components.map((component) => ({
      componentPartId: component.partId,
      qty: String(component.qtyMilli / 1000),
    })),
  };
}

/** Old and new stock takes carry their original count and balance in the same audit note. */
function movementNote(row: LedgerEntry, unit: PartUnit, isKit: boolean) {
  if (row.reason !== "stock_take" || !row.notes) return row.notes;
  const count = /(?:^| — )counted (\d+) milli \(recorded (-?\d+) milli\)$/.exec(row.notes);
  if (!count) return row.notes;
  const note = row.notes.slice(0, count.index);
  return [note, `Shelf count: ${formatQuantity(Number(count[1]), unit, isKit)} (previously ${formatQuantity(Number(count[2]), unit, isKit)})`].filter(Boolean).join(" · ");
}
