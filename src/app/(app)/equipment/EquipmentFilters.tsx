import { ListFilter, X } from "lucide-react";
import Link from "next/link";
import { ASSET_CATEGORIES, type AssetCategory } from "@/db/schema";
import { CATEGORY_LABEL, SYSTEM_KIND_LABEL } from "@/features/assets/labels";
import { symbolFilterLabel } from "@/features/assets/houseSymbols";
import { ISSUE_LABEL, type EquipmentIssue } from "@/features/assets/equipmentIssues";
import type { SystemChoice } from "@/server/queries/assets/systemChoices";
import { Button, Field, Popover, PopoverClose, Select } from "@/ui";

export interface EquipmentFilters {
  category: AssetCategory | "";
  systemId: string;
  symbol: string;
  issue: EquipmentIssue | "";
}

export const ALL_EQUIPMENT: EquipmentFilters = { category: "", systemId: "", symbol: "", issue: "" };
export const UNGROUPED = "__ungrouped";

interface FilterProps {
  filters: EquipmentFilters;
  systems: SystemChoice[];
  shown: number;
  onChange: (filters: EquipmentFilters) => void;
}

export function EquipmentFilterMenu({ filters, systems, symbols, issues, shown, onChange }: FilterProps & {
  symbols: { value: string; label: string }[];
  issues: { value: EquipmentIssue; count: number }[];
}) {
  const count = Object.values(filters).filter(Boolean).length;
  return (
    <Popover
      ariaLabel="Equipment filters"
      align="end"
      className="w-80 space-y-3"
      trigger={
        <Button
          aria-label={count ? `Equipment filters, ${count} active` : "Equipment filters"}
          variant={count ? "primary" : "secondary"}
          className="min-h-11 min-w-11 px-2 md:min-h-9"
          icon={<ListFilter aria-hidden="true" className="size-4" />}
        >
          <span className="hidden sm:inline">Filters</span>
          {count > 0 && count}
        </Button>
      }
    >
      {issues.length > 0 && (
        <Field label="Needs attention">
          {({ id }) => (
            <Select id={id} value={filters.issue || "__all"}
              options={[
                { value: "__all", label: "Any status" },
                ...issues.map(({ value, count }) => ({ value, label: `${ISSUE_LABEL[value]} (${count})` })),
              ]}
              onValueChange={value => onChange({
                ...filters, issue: issues.find(item => item.value === value)?.value ?? "",
              })} />
          )}
        </Field>
      )}
      <Field label="Category">
        {({ id }) => (
          <Select
            id={id}
            value={filters.category || "__all"}
            onValueChange={(value) => onChange({
              ...filters, category: ASSET_CATEGORIES.find((item) => item === value) ?? "",
            })}
            options={[
              { value: "__all", label: "All categories" },
              ...ASSET_CATEGORIES.map((value) => ({ value, label: CATEGORY_LABEL[value] })),
            ]}
          />
        )}
      </Field>
      {symbols.length > 0 && (
        <Field label="House symbol">
          {({ id }) => (
            <Select id={id} value={filters.symbol || "__all"} options={symbols}
              onValueChange={value => onChange({ ...filters, symbol: value === "__all" ? "" : value })} />
          )}
        </Field>
      )}
      {(systems.length > 0 || filters.systemId) && (
        <Field label="System">
          {({ id }) => (
            <Select
              id={id}
              value={filters.systemId || "__all"}
              placeholder="Unavailable system"
              onValueChange={(value) => onChange({ ...filters, systemId: value === "__all" ? "" : value })}
              options={[
                { value: "__all", label: "All equipment" },
                { value: UNGROUPED, label: "No active system" },
                ...systems.map((item) => ({
                  value: item.id, label: item.name, hint: SYSTEM_KIND_LABEL[item.kind],
                })),
              ]}
            />
          )}
        </Field>
      )}
      <div className="flex items-center justify-between gap-2 border-t border-line pt-3">
        <Button variant="ghost" disabled={!count} onClick={() => onChange(ALL_EQUIPMENT)}>Reset</Button>
        <PopoverClose asChild>
          <Button variant="primary">Show {shown} {shown === 1 ? "record" : "records"}</Button>
        </PopoverClose>
      </div>
    </Popover>
  );
}

export function ActiveEquipmentFilters({ filters, systems, onChange, shown, selectAll }: FilterProps & { selectAll?: () => void }) {
  const system = systems.find(item => item.id === filters.systemId);
  const systemName = filters.systemId === UNGROUPED ? "No active system" : system?.name ?? "Unavailable system";
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {filters.issue && (
        <Button size="sm" className="min-w-0 max-w-full" onClick={() => onChange({ ...filters, issue: "" })}
          aria-label={`Clear status filter, ${ISSUE_LABEL[filters.issue]}`}
          iconTrailing={<X aria-hidden="true" className="size-3.5 shrink-0" />}>
          <span className="truncate">{ISSUE_LABEL[filters.issue]}</span>
        </Button>
      )}
      {filters.category && (
        <Button size="sm" onClick={() => onChange({ ...filters, category: "" })}
          aria-label={`Clear category filter, ${CATEGORY_LABEL[filters.category]}`}
          iconTrailing={<X aria-hidden="true" className="size-3.5" />}>
          {CATEGORY_LABEL[filters.category]}
        </Button>
      )}
      {filters.symbol && (
        <Button size="sm" className="min-w-0 max-w-full" onClick={() => onChange({ ...filters, symbol: "" })}
          aria-label={`Clear House symbol filter, ${symbolFilterLabel(filters.symbol)}`}
          iconTrailing={<X aria-hidden="true" className="size-3.5 shrink-0" />}>
          <span className="truncate">{symbolFilterLabel(filters.symbol)}</span>
        </Button>
      )}
      {filters.systemId && (
        <Button size="sm" className="min-w-0 max-w-full" onClick={() => onChange({ ...filters, systemId: "" })}
          aria-label={`Clear system filter, ${systemName}`}
          iconTrailing={<X aria-hidden="true" className="size-3.5 shrink-0" />}>
          <span className="truncate">{systemName}</span>
        </Button>
      )}
      {system && (
        <Link href={`/equipment/systems?system=${encodeURIComponent(system.id)}`}
          className="inline-flex min-h-11 items-center text-sm text-accent-text underline underline-offset-4 md:min-h-8">
          Open system
        </Link>
      )}
      {selectAll ? (
        <Button size="sm" variant="ghost" className="min-h-11 px-1 text-accent-text md:min-h-8" onClick={selectAll}>
          Select {shown} shown
        </Button>
      ) : <span className="text-xs text-ink-3">{shown} shown</span>}
    </div>
  );
}
