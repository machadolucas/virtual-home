"use client";

import Link from "next/link";
import { ListChecks, Search, Trash2 } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { EquipmentGroup, EquipmentListRow } from "@/server/queries/assets/list";
import { bulkRemoveEquipment } from "@/server/actions/assets/bulk";
import { permanentlyDeleteEquipment } from "@/server/actions/assets/trash";
import { equipmentMatchReason } from "@/features/assets/searchNames";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { useAction } from "@/features/settings/actionClient";
import {
  ASSET_STATUS_LABEL,
  ASSET_STATUS_TONE,
  CATEGORY_LABEL,
  LINK_STATE_META,
} from "@/features/assets/labels";
import { Badge, Button, Checkbox, Dialog, Input, Panel, StatusDot, cn } from "@/ui";

interface EquipmentListProps {
  groups: EquipmentGroup[];
  total: number;
  mode?: "active" | "trash";
  blockers?: Record<string, string>;
}

const BULK_REMOVE_LIMIT = 1000;

export function EquipmentList({
  groups,
  total,
  mode = "active",
  blockers = {},
}: EquipmentListProps) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [selecting, setSelecting] = useState(false);
  const selectionControlsId = useId();
  const searchInput = useRef<HTMLInputElement>(null);
  const selectionToggle = useRef<HTMLButtonElement>(null);
  const confirmReturnFocus = useRef<HTMLElement | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const terms = useMemo(() => searchTerms(query), [query]);
  const filteredGroups = useMemo(
    () =>
      groups.flatMap((group) => {
        const rows = group.rows.flatMap((row) => {
          const direct = matchesSearchTerms(terms, [
            row.name, row.manufacturer, row.modelName, row.locationName, row.locationPath, CATEGORY_LABEL[row.category],
          ]);
          const code = !direct && [row.modelCode, row.productCode].find(value => value && matchesSearchTerms(terms,
            [value, row.name, row.locationName, row.locationPath, row.manufacturer, row.modelName]));
          const reason = direct ? null : code ? `${code === row.modelCode ? "Home Assistant model" : "Product code"} · ${code}`
            : equipmentMatchReason(row.searchNames, terms);
          return direct || reason ? [{ ...row, reason }] : [];
        });
        return rows.length === 0 ? [] : [{ ...group, rows }];
      }),
    [groups, terms],
  );
  const shownRows = filteredGroups.flatMap((group) => group.rows);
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

  const remove = useAction(bulkRemoveEquipment, {
    successTitle: "Equipment removed",
    successDescription: (data) =>
      `Removed ${data.removedCount} equipment ${data.removedCount === 1 ? "record" : "records"} from the active list.`,
    messages: {
      equipment_changed:
        "The equipment list changed while this dialog was open. Nothing was removed; refresh and choose again.",
    },
    onSuccess: () => {
      confirmReturnFocus.current = selectionToggle.current;
      setConfirmOpen(false);
      setSelected(new Set());
      setSelecting(false);
      router.refresh();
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
      confirmReturnFocus.current = selectionToggle.current;
      setConfirmOpen(false);
      setSelected(new Set());
      setSelecting(false);
      router.refresh();
    },
  });
  const pending = remove.pending || permanentlyDelete.pending;
  const activeCall = mode === "trash" ? permanentlyDelete : remove;

  function setRowSelected(id: string, checked: boolean | "indeterminate"): void {
    if (!selecting || pending || (mode === "trash" && blockers[id] !== undefined)) return;
    setSelected((current) => {
      const next = new Set(current);
      if (checked === true && next.size < BULK_REMOVE_LIMIT) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function setVisibleSelected(checked: boolean | "indeterminate"): void {
    if (!selecting || pending) return;
    setSelected((current) => {
      const next = new Set(current);
      for (const row of visibleRows) {
        if (checked === true) {
          if (next.size < BULK_REMOVE_LIMIT || next.has(row.id)) next.add(row.id);
        } else {
          next.delete(row.id);
        }
      }
      return next;
    });
  }

  return (
    <div className="flex flex-col gap-4" aria-busy={pending || undefined}>
      <div className="sticky top-0 z-10 rounded-lg border border-line bg-surface/95 p-3 shadow-panel backdrop-blur">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
          <Input
            ref={searchInput}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            disabled={pending}
            placeholder="Name, old name, room or entity ID"
            aria-label="Filter equipment"
            icon={<Search aria-hidden="true" />}
            className="w-full sm:max-w-sm"
          />
          <Button
            ref={selectionToggle}
            type="button"
            variant="secondary"
            size="sm"
            icon={<ListChecks aria-hidden="true" />}
            aria-expanded={selecting}
            aria-controls={selectionControlsId}
            disabled={pending}
            onClick={() => {
              if (selecting) setSelected(new Set());
              setSelecting(!selecting);
            }}
          >
            {selecting ? "Done selecting" : "Select equipment"}
          </Button>
        </div>
        <div id={selectionControlsId} hidden={!selecting}>
          {selecting ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
              <Checkbox
                checked={everyVisibleSelected ? true : visibleSelected > 0 ? "indeterminate" : false}
                onCheckedChange={setVisibleSelected}
                disabled={pending || visibleRows.length === 0}
                label={terms.length === 0 ? "Select all" : "Select all filtered"}
              />
              <p role="status" className="flex-1 text-xs leading-5 text-ink-3">
                {shownRows.length} shown · {selectedRows.length} selected
                {hiddenSelected > 0 ? ` · ${hiddenSelected} hidden by the filter` : ""}
                {selected.size >= BULK_REMOVE_LIMIT ? ` · Limit of ${BULK_REMOVE_LIMIT.toLocaleString()} reached` : ""}
              </p>
              <Button
                variant="danger"
                icon={<Trash2 aria-hidden="true" />}
                disabled={selectedRows.length === 0 || pending}
                onClick={(event) => {
                  confirmReturnFocus.current = event.currentTarget;
                  setConfirmOpen(true);
                }}
              >
                {mode === "trash" ? "Delete permanently" : "Remove selected"}
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      {filteredGroups.length === 0 ? (
        <Panel>
          <div className="flex flex-wrap items-center gap-3">
            <p role="status" className="text-sm text-ink-2">No equipment matches “{query.trim()}”.</p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => {
                setQuery("");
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
                  className="flex min-h-16 items-stretch border-b border-line last:border-b-0"
                >
                  {selecting && blockers[row.id] === undefined ? (
                    <div className="flex w-11 shrink-0 items-center justify-center pl-2">
                      <Checkbox
                        checked={selected.has(row.id)}
                        onCheckedChange={(checked) => setRowSelected(row.id, checked)}
                        disabled={pending}
                        ariaLabel={`Select ${row.name}`}
                      />
                    </div>
                  ) : null}
                  <Link
                    href={`/equipment/${row.id}`}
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
                        <span className="text-sm font-semibold text-ink">{row.name}</span>
                        <Badge tone="neutral" size="sm">
                          {CATEGORY_LABEL[row.category]}
                        </Badge>
                        {row.mappedKind && <span className="text-xs text-ink-3">{row.mappedKind === "floor" ? "Map level only" : "Room from House"}</span>}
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
                      {(row.manufacturer || row.modelName) && (
                        <span className="text-xs leading-5 text-ink-3">
                          {[row.manufacturer, row.modelName].filter(Boolean).join(" ")}
                        </span>
                      )}
                    </span>
                    {blockers[row.id] === undefined ? null : (
                      <span className="text-xs text-ink-3">Kept: {blockers[row.id]}</span>
                    )}

                    <span className="flex shrink-0 flex-wrap items-center gap-3 sm:w-80 sm:justify-end">
                      {row.openTaskCount === 0 ? null : (
                        <span className="flex items-center gap-1.5">
                          <StatusDot
                            kind={row.overdueTaskCount > 0 ? "due" : "unknown"}
                            label={row.overdueTaskCount > 0 ? `${row.overdueTaskCount} due now` : "open tasks"}
                          />
                          <span className="vh-tnum text-xs text-ink-2">{row.openTaskCount} open</span>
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
