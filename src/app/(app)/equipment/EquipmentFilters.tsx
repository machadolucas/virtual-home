import { ListFilter, X } from "lucide-react";
import { ASSET_CATEGORIES, type AssetCategory } from "@/db/schema";
import { CATEGORY_LABEL, SYSTEM_KIND_LABEL } from "@/features/assets/labels";
import type { SystemChoice } from "@/server/queries/assets/systemChoices";
import { Button, Field, Popover, PopoverClose, Select } from "@/ui";

export interface EquipmentFilters {
  category: AssetCategory | "";
  systemId: string;
}

export const ALL_EQUIPMENT: EquipmentFilters = { category: "", systemId: "" };
export const UNGROUPED = "__ungrouped";

interface FilterProps {
  filters: EquipmentFilters;
  systems: SystemChoice[];
  shown: number;
  onChange: (filters: EquipmentFilters) => void;
}

export function EquipmentFilterMenu({ filters, systems, shown, onChange }: FilterProps) {
  const count = Number(Boolean(filters.category)) + Number(Boolean(filters.systemId));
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
      {(systems.length > 0 || filters.systemId) && (
        <Field label="System">
          {({ id }) => (
            <Select
              id={id}
              value={filters.systemId || "__all"}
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

export function ActiveEquipmentFilters({ filters, systems, onChange, shown }: FilterProps) {
  const systemName = filters.systemId === UNGROUPED ? "No active system"
    : systems.find((item) => item.id === filters.systemId)?.name ?? "Unavailable system";
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {filters.category && (
        <Button size="sm" onClick={() => onChange({ ...filters, category: "" })}
          aria-label={`Clear category filter, ${CATEGORY_LABEL[filters.category]}`}
          iconTrailing={<X aria-hidden="true" className="size-3.5" />}>
          {CATEGORY_LABEL[filters.category]}
        </Button>
      )}
      {filters.systemId && (
        <Button size="sm" className="min-w-0 max-w-full" onClick={() => onChange({ ...filters, systemId: "" })}
          aria-label={`Clear system filter, ${systemName}`}
          iconTrailing={<X aria-hidden="true" className="size-3.5 shrink-0" />}>
          <span className="truncate">{systemName}</span>
        </Button>
      )}
      <span className="text-xs text-ink-3">{shown} shown</span>
    </div>
  );
}
