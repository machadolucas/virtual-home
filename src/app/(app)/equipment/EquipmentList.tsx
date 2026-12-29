"use client";

import Link from "next/link";
import type { Route } from "next";
import { ListChecks, MapPin, Network, Search, Tags, Trash2 } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { EquipmentGroup, EquipmentListRow } from "@/server/queries/assets/list";
import type { SystemChoice } from "@/server/queries/assets/systemChoices";
import type { ModelGroup } from "@/server/queries/assets/modelGroups";
import { bulkRemoveEquipment } from "@/server/actions/assets/bulk";
import { permanentlyDeleteEquipment } from "@/server/actions/assets/trash";
import { equipmentMatchReason } from "@/features/assets/searchNames";
import { directoryRooms } from "@/features/assets/coverageRooms";
import { ISSUE_LABEL, issueCounts, matchesIssue } from "@/features/assets/equipmentIssues";
import { SYMBOL_LABEL } from "@/house/model/placementSymbols";
import { matchesSymbol, suggestedHouseCategory, symbolOptions, symbolTerms } from "@/features/assets/houseSymbols";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { useAction } from "@/features/settings/actionClient";
import {
  ASSET_STATUS_LABEL,
  ASSET_STATUS_TONE,
  CATEGORY_LABEL,
  LINK_STATE_META,
} from "@/features/assets/labels";
import { Badge, Button, Checkbox, Dialog, Input, Panel, StatusDot, cn } from "@/ui";
import { CategoryDialog, type CategoryReview } from "./CategoryDialog";
import { RoomReview } from "./RoomReview";
import { CheckReadings } from "./CheckReadings";
import { BatteryBatch, type BatterySelection } from "./BatteryBatch";
import { FillInstallationDates, type InstallationSelection } from "./FillInstallationDates";
import type { RoomDifference } from "@/server/queries/assets/roomDifferences";
import { ActiveEquipmentFilters, ALL_EQUIPMENT, directorySystem, EquipmentFilterMenu, UNGROUPED, type EquipmentFilters } from "./EquipmentFilters";
import { AddToSystemDialog, type SystemReview, type SystemReceipt } from "./AddToSystemDialog";

interface EquipmentListProps {
  accountId: string;
  today: string;
  groups: EquipmentGroup[];
  systems: SystemChoice[];
  models: ModelGroup[];
  total: number;
  mode?: "active" | "trash";
  blockers?: Record<string, string>;
}

const SELECTION_LIMIT = 1000;
const INSTALLATION_DATE_LIMIT = 200;
const BATTERY_REVIEW_LIMIT = 200;

function replaceDirectoryFilters(previous: EquipmentFilters, next: EquipmentFilters) {
  const url = new URL(window.location.href);
  if (url.pathname !== "/equipment") return;
  if (next.systemId !== previous.systemId) {
    if (!next.systemId || next.systemId === UNGROUPED) url.searchParams.delete("system");
    else url.searchParams.set("system", next.systemId);
    if (next.systemId === UNGROUPED) url.searchParams.set("ungrouped", "1");
    else url.searchParams.delete("ungrouped");
  }
  if (next.model !== previous.model) {
    if (next.model) url.searchParams.set("model", next.model);
    else url.searchParams.delete("model");
  }
  if (url.href === window.location.href) return;
  const { vhRecord, vhEditorGuard } = window.history.state ?? {};
  window.history.replaceState({ vhRecord, vhEditorGuard }, "", url);
}

type BatchReceipt = { ids: string[] } & (
  | ({ kind: "system" } & SystemReceipt)
  | { kind: "category"; summary: string }
);

export function EquipmentList({
  accountId,
  today,
  groups,
  systems,
  models,
  total,
  mode = "active",
  blockers = {},
}: EquipmentListProps) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const pathname = usePathname();
  const search = useSearchParams();
  const modelIds = search.getAll("model");
  const active = pathname === "/equipment" && mode === "active";
  const requested = active ? directorySystem(search, systems) : "";
  const model = modelIds.length === 1 ? modelIds[0] : undefined;
  const requestedModel = !active || !modelIds.length ? ""
    : model && models.some(item => item.value === model) ? model : "__unavailable";
  const [last, setLast] = useState({ systemId: requested, model: requestedModel });
  const [filters, setFilters] = useState({ ...ALL_EQUIPMENT, ...last });
  // A record sheet parks the directory under another URL. Reconcile only the
  // URL filters on return or query-only navigation, preserving search and selection.
  if (active && (requested !== last.systemId || requestedModel !== last.model)) {
    setLast({ systemId: requested, model: requestedModel });
    setFilters({ ...filters, model: requestedModel, systemId: requested });
  }
  const [categoryReview, setCategoryReview] = useState<{ accountId: string; rows: CategoryReview[] } | null>(null);
  const [rooms, setRooms] = useState<RoomDifference[] | null>(null);
  const [batteryReview, setBatteryReview] = useState<BatterySelection | null>(null);
  const [installationReview, setInstallationReview] = useState<InstallationSelection | null>(null);
  const filtered = Object.values(filters).some(Boolean);
  const modelMembers = useMemo(() => filters.model
    ? new Set(models.find(item => item.value === filters.model)?.assetIds ?? []) : null,
    [models, filters.model]);
  const systemMembers = useMemo(() => {
    if (!filters.systemId) return null;
    if (filters.systemId === UNGROUPED) return new Set(systems.flatMap((item) => item.memberAssetIds));
    // A group removed in another window must never expand a selection to the whole directory.
    return new Set(systems.find((item) => item.id === filters.systemId)?.memberAssetIds ?? []);
  }, [filters.systemId, systems]);
  const [selecting, setSelecting] = useState(false);
  const selectionControlsId = useId();
  const directory = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const selectionToggle = useRef<HTMLButtonElement>(null);
  const confirmReturnFocus = useRef<HTMLElement | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [systemReview, setSystemReview] = useState<SystemReview | null>(null);
  const [receipt, setReceipt] = useState<BatchReceipt | null>(null);
  const terms = useMemo(() => searchTerms(query), [query]);
  const matchingGroups = useMemo(
    () =>
      groups.flatMap((group) => {
        const rows = group.rows.flatMap((row) => {
          if (filters.category && row.category !== filters.category) return [];
          if (modelMembers && !modelMembers.has(row.id)) return [];
          if (systemMembers) {
            const member = systemMembers.has(row.id);
            if (filters.systemId === UNGROUPED ? member : !member) return [];
          }
          const direct = matchesSearchTerms(terms, [
            row.name, row.manufacturer, row.modelName, row.locationName, row.locationPath, CATEGORY_LABEL[row.category],
            symbolTerms(row.houseSymbol), row.roomDifference?.mappedPath ?? null,
          ]);
          const code = !direct && [row.modelCode, row.productCode].find(value => value && matchesSearchTerms(terms,
            [value, row.name, row.locationName, row.locationPath, row.manufacturer, row.modelName]));
          const match = !direct && !code ? equipmentMatchReason(row.searchNames, terms) : null;
          const reason = code ? `${code === row.modelCode ? "Home Assistant model" : "Product code"} · ${code}` : match?.label;
          return direct || reason ? [{ ...row, reason, connections: match?.connections }] : [];
        });
        return rows.length === 0 ? [] : [{ ...group, rows }];
      }),
    [groups, terms, filters.category, filters.systemId, systemMembers, modelMembers],
  );
  const bySymbol = useMemo(() => filters.symbol ? matchingGroups.flatMap(group => {
    const rows = group.rows.filter(row => matchesSymbol(filters.symbol, row.houseSymbol));
    return rows.length ? [{ ...group, rows }] : [];
  }) : matchingGroups, [matchingGroups, filters.symbol]);
  const issues = useMemo(() => mode === "active"
    ? issueCounts(bySymbol.flatMap(group => group.rows), filters.issue) : [], [mode, bySymbol, filters.issue]);
  const filteredGroups = useMemo(() => filters.issue ? bySymbol.flatMap(group => {
    const rows = group.rows.filter(row => matchesIssue(filters.issue, row));
    return rows.length ? [{ ...group, rows }] : [];
  }) : bySymbol, [bySymbol, filters.issue]);
  const symbols = useMemo(() => symbolOptions(
    groups.flatMap(group => group.rows.map(row => row.houseSymbol)),
    matchingGroups.flatMap(group => group.rows.filter(row => matchesIssue(filters.issue, row)).map(row => row.houseSymbol)),
    filters.symbol,
  ), [groups, matchingGroups, filters.symbol, filters.issue]);
  const shortcuts = !filters.category && !filters.model && !filters.symbol && !filters.issue &&
    !terms.length && !selecting && !receipt
    ? issues.filter(({ value }) => value === "missing" || value === "low" || value === "due") : [];
  const targetTab = filters.issue === "due" ? "maintenance"
    : filters.issue === "missing" || filters.issue === "unread" || filters.issue === "battery" ? "connections" : null;
  const shownRows = filteredGroups.flatMap((group) => group.rows);
  const canReviewShown = mode === "active" && !selecting && !receipt && shownRows.length > 0;
  const connected = canReviewShown ? shownRows.filter(row => row.status === "installed" &&
    !row.isVirtual && row.category !== "software" && !!row.linkCount) : [];
  const showDateReview = canReviewShown && filters.issue === "undated";
  const appliances = canReviewShown && filters.symbol ? shownRows.filter(row => row.category === "appliance") : [];
  const suggested = appliances.length <= SELECTION_LIMIT ? suggestedHouseCategory(appliances) : undefined;
  const showBatteryReview = canReviewShown &&
    (filters.issue === "battery" || filters.issue === "low" || filters.issue === "unread");
  const differences = mode === "active" && !selecting && !receipt
    ? shownRows.flatMap(row => row.roomDifference ? [row.roomDifference] : []) : [];
  const visibleRows = shownRows.filter((row) => mode === "active" || blockers[row.id] === undefined);
  const visibleSelected = visibleRows.filter((row) => selected.has(row.id)).length;
  const everyVisibleSelected = visibleRows.length > 0 && visibleSelected === visibleRows.length;
  const visibleIds = new Set(visibleRows.map(({ id }) => id));
  const rowsById = useMemo(
    () => new Map(groups.flatMap((group) => group.rows).map((row) => [row.id, row])),
    [groups],
  );
  const selectedRows = [...selected]
    .map((id) => rowsById.get(id))
    .filter(
      (row): row is EquipmentListRow =>
        row !== undefined && (mode === "active" || blockers[row.id] === undefined),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  const hiddenSelected = selectedRows.length - visibleSelected;
  const withBattery = selectedRows.filter(row => row.battery !== null);
  const undated = selectedRows.filter(row => row.missingInstallation);
  const exceedsLimit = hiddenSelected + visibleRows.length > SELECTION_LIMIT;
  // Keep the IDs for a follow-up, separate from the active selection. A filter may now
  // hide those rows, so re-read the details and visibility before opening either review.
  const recent = receipt?.ids.map(id => rowsById.get(id)).filter(row => row !== undefined) ?? [];
  const complete = receipt && recent.length === receipt.ids.length;

  function reviewSystem(rows: EquipmentListRow[], opener: HTMLElement) {
    confirmReturnFocus.current = opener;
    setSystemReview({
      accountId,
      systems,
      rooms: directoryRooms(rows),
      rows: rows.map(({ id, name, locationPath, houseSymbol }) => ({
        id, name, locationPath, houseSymbol, hidden: !visibleIds.has(id),
      })),
    });
  }

  function reviewCategory(rows: EquipmentListRow[], opener: HTMLElement) {
    confirmReturnFocus.current = opener;
    setCategoryReview({ accountId, rows: rows.map(row => ({ ...row, hidden: !visibleIds.has(row.id) })) });
  }

  function reviewBatteries(equipment: EquipmentListRow[], opener: HTMLElement) {
    const rows = equipment.flatMap(row => row.battery ? [{
      id: row.id, name: row.name, locationPath: row.locationPath, hidden: !visibleIds.has(row.id),
    }] : []);
    if (!rows.length || rows.length > BATTERY_REVIEW_LIMIT) return;
    confirmReturnFocus.current = opener;
    setBatteryReview({ accountId, omitted: equipment.length - rows.length, rows });
  }

  function reviewDates(equipment: EquipmentListRow[], opener: HTMLElement) {
    const rows = equipment.flatMap(row => row.missingInstallation ? [{
      assetId: row.id, name: row.name, updatedAtMs: row.updatedAtMs, houseSymbol: row.houseSymbol,
      precision: row.missingInstallation.precision, hidden: !visibleIds.has(row.id),
      hint: [row.locationPath, [row.manufacturer, row.modelName].filter(Boolean).join(" "),
        row.houseSymbol && SYMBOL_LABEL[row.houseSymbol]].filter(Boolean).join(" · "),
    }] : []);
    if (!rows.length || rows.length > INSTALLATION_DATE_LIMIT) return;
    confirmReturnFocus.current = opener;
    setInstallationReview({ accountId, skipped: equipment.length - rows.length, rows });
  }

  function showFirstMatch() {
    // When filtering far down the directory, keep the toolbar in place and bring
    // the first result below it without making the member scroll past the header again.
    const list = directory.current;
    const scroller = list?.closest("[data-page-scroll]");
    if (!list || !scroller) return;
    const offset = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (offset < 0) scroller.scrollTop += offset;
  }

  function changeFilters(next: EquipmentFilters) {
    replaceDirectoryFilters(filters, next);
    setFilters(next);
    setReceipt(null);
    showFirstMatch();
  }

  function finishSelection(returnFocus: HTMLElement | null = selectionToggle.current) {
    confirmReturnFocus.current = returnFocus;
    setSelected(new Set());
    setSelecting(false);
    router.refresh();
  }

  const remove = useAction(bulkRemoveEquipment, {
    successTitle: "Equipment removed",
    successDescription: (data) =>
      `Removed ${data.removedCount} equipment ${data.removedCount === 1 ? "record" : "records"} from the active list.`,
    messages: {
      equipment_changed:
        "The equipment list changed while this dialog was open. Nothing was removed; refresh and choose again.",
    },
    onSuccess: () => {
      setConfirmOpen(false);
      finishSelection();
    },
  });
  const permanentlyDelete = useAction(permanentlyDeleteEquipment, {
    successTitle: "Equipment permanently deleted",
    successDescription: (data) => `Deleted ${data.deletedCount} unused ${data.deletedCount === 1 ? "record" : "records"}.`,
    messages: {
      equipment_not_deletable:
        "The trash changed or one of these records now has history. Nothing was deleted; refresh and choose again.",
    },
    onSuccess: () => {
      setConfirmOpen(false);
      finishSelection();
    },
  });
  const pending = remove.pending || permanentlyDelete.pending;
  const activeCall = mode === "trash" ? permanentlyDelete : remove;

  function setRowSelected(id: string, checked: boolean | "indeterminate"): void {
    if (!selecting || pending || (mode === "trash" && blockers[id] !== undefined)) return;
    setSelected((current) => {
      const next = new Set(current);
      if (checked === true) {
        if (next.size < SELECTION_LIMIT) next.add(id);
      } else next.delete(id);
      return next;
    });
  }

  function selectRows(rows: EquipmentListRow[], checked: boolean): void {
    if (!selecting || pending) return;
    setSelected((current) => {
      const next = new Set(current);
      for (const row of rows) {
        if (checked) next.add(row.id);
        else next.delete(row.id);
      }
      return next.size > SELECTION_LIMIT ? current : next;
    });
  }

  function groupAction(group: EquipmentGroup) {
    if (mode !== "active" || !selecting || filteredGroups.length < 2 || group.rows.length < 2) return null;
    const remaining = group.rows.filter(row => !selected.has(row.id)).length;
    const label = `${remaining ? "Select" : "Clear"} ${group.rows.length} shown`;
    return (
      <Button size="sm" variant="ghost" className="min-h-11 text-accent-text sm:min-h-9"
        aria-label={`${label} in ${group.rows[0]?.locationPath ?? group.locationName}`}
        disabled={pending || selected.size + remaining > SELECTION_LIMIT}
        onClick={() => selectRows(group.rows, remaining > 0)}>
        {label}
      </Button>
    );
  }

  return (
    <div ref={directory} className="flex flex-col gap-4" aria-busy={pending || undefined}>
      <div className="sticky top-0 z-10 rounded-lg border border-line bg-surface/95 p-3 shadow-panel backdrop-blur [@media(max-height:520px)]:static">
        <div className="flex items-center gap-2">
          <Input
            ref={searchInput}
            type="search"
            value={query}
            onChange={(event) => {
              setReceipt(null);
              setQuery(event.target.value);
              showFirstMatch();
            }}
            disabled={pending}
            placeholder={symbols.length ? "Name, room, symbol or entity ID" : "Name, old name, room or entity ID"}
            aria-label="Filter equipment"
            icon={<Search aria-hidden="true" />}
            className="min-h-11 w-full md:min-h-9"
          />
          {mode === "active" && (
            <EquipmentFilterMenu filters={filters} systems={systems} models={models} symbols={symbols} issues={issues}
              shown={shownRows.length} onChange={changeFilters} />
          )}
          <Button
            ref={selectionToggle}
            type="button"
            variant="secondary"
            size="sm"
            className="min-h-11 shrink-0 md:min-h-9"
            aria-label={selecting ? "Done selecting" : "Select equipment"}
            icon={<ListChecks aria-hidden="true" className="hidden size-4 sm:block" />}
            aria-expanded={selecting}
            aria-controls={selectionControlsId}
            disabled={pending}
            onClick={() => {
              setReceipt(null);
              if (selecting) setSelected(new Set());
              setSelecting(!selecting);
            }}
          >
            <span className="sm:hidden">{selecting ? "Done" : "Select"}</span>
            <span className="hidden sm:inline">{selecting ? "Done selecting" : "Select equipment"}</span>
          </Button>
        </div>
        {mode === "active" && (filtered || (!selecting && terms.length > 0)) && (
          <ActiveEquipmentFilters filters={filters} systems={systems} models={models} shown={shownRows.length} onChange={changeFilters}
            selectAll={selecting || !shownRows.length || exceedsLimit || pending ? undefined : () => {
              setReceipt(null);
              setSelected(visibleIds);
              setSelecting(true);
              selectionToggle.current?.focus({ preventScroll: true });
            }}
          />
        )}
        <div id={selectionControlsId} hidden={!selecting}>
          {selecting ? (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-line pt-2 sm:mt-3 sm:gap-3 sm:pt-3">
              <Checkbox
                checked={everyVisibleSelected ? true : visibleSelected > 0 ? "indeterminate" : false}
                onCheckedChange={checked => selectRows(visibleRows, checked === true)}
                disabled={pending || visibleRows.length === 0 || exceedsLimit}
                label={!filtered && terms.length === 0 ? "Select all" : "Select all filtered"}
              />
              <p role="status" className={cn("min-w-24 flex-1 text-xs leading-5 text-ink-3", hiddenSelected > 0 && mode === "active" && "max-sm:order-1 max-sm:basis-full")}>
                {shownRows.length} shown · {selectedRows.length} selected
                {hiddenSelected > 0 ? ` · ${hiddenSelected} hidden by the filter` : ""}
                {exceedsLimit ? ` · Narrow the filter to select up to ${SELECTION_LIMIT.toLocaleString()} records` :
                  selected.size >= SELECTION_LIMIT ? ` · Limit of ${SELECTION_LIMIT.toLocaleString()} reached` : ""}
              </p>
              {hiddenSelected > 0 && mode === "active" && (
                <Button size="sm" variant="ghost" className="min-h-11 px-1 text-accent-text sm:min-h-9" disabled={pending}
                  onClick={() => {
                    setSelected(new Set(selectedRows.filter(row => visibleIds.has(row.id)).map(row => row.id)));
                    searchInput.current?.focus({ preventScroll: true });
                  }}>
                  Deselect {hiddenSelected} hidden
                </Button>
              )}
              <div className={mode === "trash" ? "contents" : "flex w-full flex-wrap gap-2 max-sm:order-2 max-sm:mt-1 sm:w-auto"}>
                {mode === "active" && (
                  <Button
                    variant="primary"
                    size="sm"
                    className="min-h-11 flex-1 md:min-h-9"
                    icon={<Network aria-hidden="true" className="hidden size-4 sm:block" />}
                    disabled={selectedRows.length === 0 || selectedRows.length > SYSTEM_MEMBER_LIMIT || pending}
                    onClick={(event) => reviewSystem(selectedRows, event.currentTarget)}
                  >
                    Add to system
                  </Button>
                )}
                {mode === "active" && (
                  <Button
                    size="sm"
                    className="min-h-11 flex-1 md:min-h-9"
                    aria-label="Change category"
                    icon={<Tags aria-hidden="true" className="hidden size-4 sm:block" />}
                    disabled={selectedRows.length === 0 || pending}
                    onClick={(event) => reviewCategory(selectedRows, event.currentTarget)}
                  >
                    <span className="sm:hidden">Category</span>
                    <span className="hidden sm:inline">Change category</span>
                  </Button>
                )}
                {mode === "active" && undated.length > 0 && (
                  <Button size="sm" className="min-h-11 flex-1 md:min-h-9" disabled={pending || undated.length > INSTALLATION_DATE_LIMIT}
                    aria-label={`Fill dates (${undated.length})`}
                    onClick={event => reviewDates(selectedRows, event.currentTarget)}>
                    <span className="sm:hidden">Dates ({undated.length})</span>
                    <span className="hidden sm:inline">Fill dates ({undated.length})</span>
                  </Button>
                )}
                {mode === "active" && withBattery.length > 0 && (
                  <Button size="sm" className="min-h-11 flex-1 md:min-h-9" disabled={pending || withBattery.length > BATTERY_REVIEW_LIMIT}
                    onClick={event => reviewBatteries(selectedRows, event.currentTarget)}>
                    Battery reminders ({withBattery.length})
                  </Button>
                )}
                <Button
                  variant="danger"
                  aria-label={mode === "trash" ? "Delete permanently" : "Remove selected"}
                  title={mode === "trash" ? undefined : "Remove selected"}
                  size={mode === "trash" ? "md" : "sm"}
                  className={mode === "trash" ? undefined : "ms-auto min-h-11 min-w-11 md:min-h-9"}
                  icon={<Trash2 aria-hidden="true" className="size-4" />}
                  disabled={selectedRows.length === 0 || pending}
                  onClick={(event) => {
                    confirmReturnFocus.current = event.currentTarget;
                    setConfirmOpen(true);
                  }}
                >
                  {mode === "trash" ? "Delete permanently" : <span className="hidden sm:inline">Remove selected</span>}
                </Button>
              </div>
              {mode === "active" && selectedRows.length > SYSTEM_MEMBER_LIMIT && (
                <p role="status" className="w-full text-xs text-ink-2">
                  Select up to {SYSTEM_MEMBER_LIMIT} units to add to a system.
                  {withBattery.length > BATTERY_REVIEW_LIMIT && ` Review up to ${BATTERY_REVIEW_LIMIT} battery links at once.`}
                  {undated.length > INSTALLATION_DATE_LIMIT && ` Fill up to ${INSTALLATION_DATE_LIMIT} installation dates at once.`}
                </p>
              )}
            </div>
          ) : null}
        </div>
        {receipt && (
          <div role="status" className="mt-2 flex flex-wrap items-center gap-x-3 text-sm text-ink-2">
            {receipt.kind === "system" ? <>
              <span className="[overflow-wrap:anywhere]">
                {receipt.addedCount === 0 ? "Already in" : `Added ${receipt.addedCount} ${receipt.addedCount === 1 ? "unit" : "units"} to`} {receipt.name}.
              </span>
              <Link href={`/equipment/systems?system=${encodeURIComponent(receipt.systemId)}`}
                className="inline-flex min-h-11 items-center text-accent-text underline underline-offset-4 md:min-h-8">
                View system
              </Link>
            </> : <span>{receipt.summary}</span>}
            {complete && recent.length <= SYSTEM_MEMBER_LIMIT && (
              <Button variant="ghost" size="sm" className="min-h-11 px-0 text-accent-text underline underline-offset-4 md:min-h-8"
                onClick={event => receipt.kind === "system"
                  ? reviewCategory(recent, event.currentTarget) : reviewSystem(recent, event.currentTarget)}>
                {receipt.kind === "system"
                  ? `Change category for ${recent.length} ${recent.length === 1 ? "unit" : "units"}`
                  : `Add ${recent.length} ${recent.length === 1 ? "unit" : "units"} to a system`}
              </Button>
            )}
          </div>
        )}
      </div>

      {(shortcuts.length > 0 || differences.length > 0 || showDateReview || showBatteryReview || suggested || connected.length > 0) && (
        <div role="group" aria-label="Equipment checks" className="-my-1 flex flex-wrap gap-1.5 sm:gap-2">
          {connected.length > 0 && (connected.length <= 500
            ? <CheckReadings scope={{ accountId, ids: connected.map(row => row.id) }} disabled={pending}
                locations={new Map(connected.map(row => [row.id, row.houseLink]))} />
            : <p className="text-sm text-ink-2">Filter to 500 connected units or fewer to check readings together.</p>)}
          {suggested && (
            <Button size="sm" variant="secondary" className="h-auto min-h-11 max-w-full whitespace-normal px-2 md:min-h-9" disabled={pending}
              onClick={event => reviewCategory(appliances, event.currentTarget)}>
              Review {appliances.length} as {CATEGORY_LABEL[suggested]}
            </Button>
          )}
          {showBatteryReview && (shownRows.length <= BATTERY_REVIEW_LIMIT ? (
            <Button size="sm" variant="secondary" className="h-auto min-h-11 max-w-full whitespace-normal px-2 md:min-h-9" disabled={pending}
              onClick={event => reviewBatteries(shownRows, event.currentTarget)}>
              Review battery reminders for {shownRows.length} shown
            </Button>
          ) : (
            <p role="status" className="text-sm text-ink-2">
              Search by room or filter by model to review up to {BATTERY_REVIEW_LIMIT} battery links at once.
            </p>
          ))}
          {showDateReview && (shownRows.length <= INSTALLATION_DATE_LIMIT ? (
            <Button size="sm" variant="secondary" className="min-h-11 px-2 md:min-h-9" disabled={pending}
              onClick={event => reviewDates(shownRows, event.currentTarget)}>
              Fill dates for {shownRows.length} shown
            </Button>
          ) : (
            <p role="status" className="text-sm text-ink-2">
              Search by room or filter by model to fill up to {INSTALLATION_DATE_LIMIT} dates at once.
            </p>
          ))}
          {shortcuts.map(({ value, count }) => (
            <Button key={value} size="sm" variant="secondary" className="min-h-11 px-2 md:min-h-9"
              aria-label={`${ISSUE_LABEL[value]}, ${count} ${count === 1 ? "unit" : "units"}`}
              onClick={() => changeFilters({ ...filters, issue: value })}>
              {ISSUE_LABEL[value]} <span className="vh-tnum rounded bg-surface-2 px-1.5 text-ink-2">{count}</span>
            </Button>
          ))}
          {differences.length > 0 && (
            <Button size="sm" variant="secondary" className="min-h-11 px-2 md:min-h-9"
              onClick={event => {
                confirmReturnFocus.current = event.currentTarget;
                setRooms(differences);
              }}>
              Compare rooms <span className="vh-tnum rounded bg-surface-2 px-1.5 text-ink-2">{differences.length}</span>
            </Button>
          )}
        </div>
      )}

      {filteredGroups.length === 0 ? (
        <Panel>
          <div className="flex flex-wrap items-center gap-3">
            <p role="status" className="text-sm text-ink-2">{terms.length ? `No equipment matches “${query.trim()}”.` : "No equipment matches these filters."}</p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => {
                setQuery("");
                changeFilters(ALL_EQUIPMENT);
                searchInput.current?.focus();
              }}
            >
              Clear filter
            </Button>
          </div>
        </Panel>
      ) : (
        filteredGroups.map((group) => (
          <Panel
            key={group.locationId ?? "__none"}
            flush
            title={group.locationName}
            actions={groupAction(group)}
            subtitle={
              group.locationId === null
                ? undefined
                : `${group.rows.length} ${group.rows.length === 1 ? "unit" : "units"}`
            }
          >
            <ul className="flex list-none flex-col">
              {group.rows.map((row) => (
                <li
                  key={row.id}
                  className="flex min-h-16 flex-wrap items-stretch border-b border-line last:border-b-0"
                >
                  {selecting && blockers[row.id] === undefined ? (
                    <div className="relative flex w-11 shrink-0 items-center justify-center">
                      <Checkbox
                        checked={selected.has(row.id)}
                        onCheckedChange={(checked) => setRowSelected(row.id, checked)}
                        disabled={pending || (!selected.has(row.id) && selected.size >= SELECTION_LIMIT)}
                        className="after:absolute after:inset-0 after:content-['']"
                        ariaLabel={`Select ${row.name}`}
                      />
                    </div>
                  ) : null}
                  <Link
                    href={targetTab || row.connections ? `/equipment/${row.id}?tab=${targetTab ?? "connections"}` : `/equipment/${row.id}`}
                    prefetch={false}
                    scroll={false}
                    aria-disabled={pending || undefined}
                    tabIndex={pending ? -1 : undefined}
                    className={cn(
                      "flex min-w-0 flex-1 flex-col gap-1.5 px-3 py-3 transition-colors duration-100",
                      "hover:bg-surface-2 sm:flex-row sm:items-center sm:gap-4",
                      "outline-none focus-visible:bg-surface-2 focus-visible:outline-2",
                      "focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      pending && "pointer-events-none opacity-60",
                    )}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-ink [overflow-wrap:anywhere]">{row.name}</span>
                        <Badge tone="neutral" size="sm">
                          {CATEGORY_LABEL[row.category]}
                        </Badge>
                        {row.mappedKind && <span className="text-xs text-ink-3">{row.mappedKind === "floor" ? "Map level only" : "Room from House"}</span>}
                        {row.roomDifference && <span className="text-xs text-ink-2 [overflow-wrap:anywhere]">In House · {row.roomDifference.mappedPath}</span>}
                        {row.status === "installed" ? null : (
                          <Badge tone={ASSET_STATUS_TONE[row.status]} size="sm">
                            {ASSET_STATUS_LABEL[row.status]}
                          </Badge>
                        )}
                        {row.isVirtual ? (
                          <Badge tone="neutral" size="sm">Software</Badge>
                        ) : null}
                      </span>
                      {row.reason && <span className="text-xs leading-5 text-ink-2 [overflow-wrap:anywhere]">{row.reason}</span>}
                      {(row.manufacturer || row.modelName || row.houseSymbol) && (
                        <span className="text-xs leading-5 text-ink-3 [overflow-wrap:anywhere]">
                          {[[row.manufacturer, row.modelName].filter(Boolean).join(" "),
                            row.houseSymbol && SYMBOL_LABEL[row.houseSymbol]].filter(Boolean).join(" · ")}
                        </span>
                      )}
                    </span>
                    {blockers[row.id] === undefined ? null : (
                      <span className="text-xs text-ink-3">Kept: {blockers[row.id]}</span>
                    )}

                    <span className="flex shrink-0 flex-wrap items-center gap-3 sm:max-w-56 sm:justify-end lg:max-w-80">
                      {row.openTaskCount === 0 ? null : (
                        <span className="flex items-center gap-1.5">
                          <StatusDot
                            kind={row.overdueTaskCount > 0 ? "due" : "unknown"}
                            label={null}
                          />
                          <span className="vh-tnum text-xs text-ink-2">
                            {row.overdueTaskCount > 0 ? `${row.overdueTaskCount} due now` : `${row.openTaskCount} open`}
                            {row.overdueTaskCount > 0 && row.openTaskCount > row.overdueTaskCount && ` · ${row.openTaskCount} open`}
                          </span>
                        </span>
                      )}
                      {row.battery === null ? null : (
                        <span className="flex items-center gap-1.5">
                          <StatusDot kind={row.battery.status} label={null} />
                          <span className="vh-tnum text-xs font-medium text-ink-2">{row.battery.label}</span>
                        </span>
                      )}
                      {row.linkState === null ? (
                        <span className="hidden text-xs text-ink-3 md:inline">Not linked</span>
                      ) : (
                        <Badge tone={LINK_STATE_META[row.linkState].tone} size="sm">
                          {LINK_STATE_META[row.linkState].label}
                        </Badge>
                      )}
                    </span>
                  </Link>
                  {mode === "active" && !selecting && row.houseLink && (
                    <Link href={row.houseLink.href as Route} prefetch={false}
                      aria-label={row.houseLink.kind === "equipment"
                        ? `Locate ${row.name} in House` : `Show room in House for ${row.name}`}
                      className="inline-flex min-h-11 w-16 shrink-0 flex-col items-center justify-center gap-1 text-xs font-medium text-accent-text hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:w-24 sm:flex-row">
                      <MapPin aria-hidden="true" className="size-4" />
                      {row.houseLink.kind === "equipment" ? "Locate" : "Room"}
                    </Link>
                  )}
                  {mode === "active" && !selecting && row.dueTask && (
                    <Link href={`/tasks/${row.dueTask.id}`} prefetch={false} scroll={false}
                      className="inline-flex min-h-11 min-w-0 basis-full items-center gap-2 px-3 py-1 text-sm font-medium text-accent-text hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:min-h-9">
                      <ListChecks aria-hidden="true" className="size-4 shrink-0" />
                      <span className="underline underline-offset-2 [overflow-wrap:anywhere]">{row.dueTask.title}</span>
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </Panel>
        ))
      )}

      <p className="text-xs leading-5 text-ink-3">
        {mode === "trash"
          ? `${total} out-of-service ${total === 1 ? "record" : "records"}. Each protected record shows why it is kept.`
          : `${total} ${total === 1 ? "unit" : "units"} in service or planned. “Battery unknown” means a reading is missing.`}
      </p>

      {rooms && (
        <RoomReview accountId={accountId} rows={rooms} returnFocusRef={confirmReturnFocus}
          onCancel={() => setRooms(null)}
          onSaved={() => {
            confirmReturnFocus.current = searchInput.current;
            setRooms(null);
            router.refresh();
          }} />
      )}

      {installationReview && <FillInstallationDates today={today} selection={installationReview} returnFocusRef={confirmReturnFocus}
        onCancel={() => setInstallationReview(null)}
        onSaved={() => {
          setInstallationReview(null);
          finishSelection(selecting ? selectionToggle.current : searchInput.current);
        }} />}

      {batteryReview && <BatteryBatch selection={batteryReview} returnFocusRef={confirmReturnFocus}
        onCancel={() => setBatteryReview(null)}
        onSaved={() => {
          setBatteryReview(null);
          finishSelection(selecting ? selectionToggle.current : searchInput.current);
        }} />}

      {categoryReview && (
        <CategoryDialog
          accountId={categoryReview.accountId}
          rows={categoryReview.rows}
          returnFocusRef={confirmReturnFocus}
          onCancel={() => setCategoryReview(null)}
          onSaved={(summary, ids) => {
            setReceipt({ kind: "category", summary, ids });
            setCategoryReview(null);
            finishSelection(selecting ? selectionToggle.current : searchInput.current);
          }}
        />
      )}

      {systemReview && (
        <AddToSystemDialog
          review={systemReview}
          returnFocusRef={confirmReturnFocus}
          onCancel={() => setSystemReview(null)}
          onSaved={(result) => {
            setSystemReview(null);
            setReceipt({ kind: "system", ...result, ids: systemReview.rows.map(row => row.id) });
            finishSelection();
          }}
        />
      )}

      <Dialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!pending) setConfirmOpen(open);
        }}
        hideClose
        returnFocusRef={confirmReturnFocus}
        title={
          mode === "trash"
            ? `Permanently delete ${selectedRows.length} equipment ${selectedRows.length === 1 ? "record" : "records"}?`
            : `Remove ${selectedRows.length} equipment ${selectedRows.length === 1 ? "unit" : "units"}?`
        }
        description={
          mode === "trash"
            ? "This cannot be undone. Only unused out-of-service records without history or external references can be deleted."
            : "They leave the active equipment list. Their service history and old Home Assistant links stay in the record."
        }
        footer={
          <>
            <Button variant="ghost" disabled={pending} onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={pending}
              disabled={selectedRows.length === 0}
              onClick={() => {
                const assetIds = selectedRows.map((row) => row.id);
                if (mode === "trash") {
                  permanentlyDelete.run({
                    assetIds,
                    idempotencyKey: permanentlyDelete.idempotencyKey,
                  });
                } else {
                  remove.run({ assetIds, idempotencyKey: remove.idempotencyKey });
                }
              }}
            >
              {mode === "trash" ? "Delete permanently" : `Remove ${selectedRows.length}`}
            </Button>
          </>
        }
      >
        <p>
          {mode === "trash"
            ? "Its Home Assistant links, placements, consumables and system memberships will also be deleted. Any record with service history or another dependency is locked outside this selection."
            : "Removed equipment can be imported from Home Assistant again later. Importing creates a current equipment record; it does not erase this one."}
        </p>
        <ul className="mt-3 max-h-56 list-disc overflow-y-auto pl-5 text-ink">
          {selectedRows.map((row) => (
            <li key={row.id}>
              {row.name}
              {!visibleIds.has(row.id) ? <span className="text-xs text-ink-3"> · Hidden by the filter</span> : null}
            </li>
          ))}
        </ul>
        {activeCall.error === null ? null : (
          <p role="alert" className="mt-3 font-medium text-overdue">{activeCall.error}</p>
        )}
      </Dialog>
    </div>
  );
}
