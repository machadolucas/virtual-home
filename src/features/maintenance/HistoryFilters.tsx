"use client";
import type { Route } from "next";
/**
 * History filters.
 *
 * The URL holds the committed filters, so a view is shareable and survives a reload.
 * Pending selections also appear immediately and build on each other while the route loads.
 */
import { startTransition, useOptimistic } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Filter, RotateCcw } from "lucide-react";
import { Button, Checkbox, Field, Input, Select } from "@/ui";
import { DEFAULT_HISTORY_TYPES, HISTORY_TYPES, HISTORY_TYPE_LABEL, type HistoryType } from "./historyTypes";

export interface HistoryFiltersProps {
  targets: readonly { value: string; label: string; hint: string }[];
  from: string | null;
  to: string | null;
  target: string | null;
  types: readonly HistoryType[];
}

const ALL_TARGETS = "__all__";
type Filters = Omit<HistoryFiltersProps, "targets">;

export function HistoryFilters({ targets, from, to, target, types }: HistoryFiltersProps) {
  const router = useRouter();
  const params = useSearchParams();
  const [optimistic, showOptimistic] = useOptimistic({ from, to, target, types, query: params.toString() });

  function navigate(filters: Filters & { query: string }) {
    startTransition(() => {
      showOptimistic(filters);
      router.replace((filters.query ? `/history?${filters.query}` : "/history") as Route);
    });
  }

  function apply(next: Partial<Filters>): void {
    const query = new URLSearchParams(optimistic.query);
    if (next.from !== undefined) setOrDelete(query, "from", next.from);
    if (next.to !== undefined) setOrDelete(query, "to", next.to);
    if (next.target !== undefined) setOrDelete(query, "target", next.target);
    if (next.types !== undefined) {
      query.delete("type");
      for (const type of next.types) query.append("type", type);
    }
    navigate({ ...optimistic, ...next, query: query.toString() });
  }

  function toggleType(type: HistoryType): void {
    const selected = optimistic.types;
    const has = selected.includes(type);
    const next = has ? selected.filter((entry) => entry !== type) : [...selected, type];
    // An empty selection would silently mean "the defaults", which is confusing; keep one on.
    apply({ types: next.length === 0 ? [type] : next });
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-line bg-surface px-4 py-3 shadow-panel">
      <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.06em] text-ink-3">
        <Filter aria-hidden="true" className="size-3.5" />
        Filters
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="From">
          {({ id }) => (
            <Input
              id={id}
              type="date"
              value={optimistic.from ?? ""}
              onChange={(event) => apply({ from: event.target.value === "" ? null : event.target.value })}
            />
          )}
        </Field>
        <Field label="To">
          {({ id }) => (
            <Input
              id={id}
              type="date"
              value={optimistic.to ?? ""}
              onChange={(event) => apply({ to: event.target.value === "" ? null : event.target.value })}
            />
          )}
        </Field>
        <Field label="Target">
          {({ id }) => (
            <Select
              id={id}
              value={optimistic.target ?? ALL_TARGETS}
              onValueChange={(value) => apply({ target: value === ALL_TARGETS ? null : value })}
              options={[
                { value: ALL_TARGETS, label: "Everything" },
                ...targets.map((option) => ({
                  value: option.value,
                  label: option.label,
                  hint: option.hint,
                })),
              ]}
            />
          )}
        </Field>
      </div>
      <fieldset>
        <legend className="text-xs font-medium text-ink-2">What to show</legend>
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
          {HISTORY_TYPES.map((type) => (
            <Checkbox
              key={type}
              checked={optimistic.types.includes(type)}
              onCheckedChange={() => toggleType(type)}
              label={HISTORY_TYPE_LABEL[type]}
            />
          ))}
        </div>
      </fieldset>
      <div>
        <Button
          variant="ghost"
          size="sm"
          icon={<RotateCcw aria-hidden="true" />}
          onClick={() => navigate({ query: "", from: null, to: null, target: null, types: DEFAULT_HISTORY_TYPES })}
        >
          Clear filters
        </Button>
      </div>
    </div>
  );
}

function setOrDelete(params: URLSearchParams, key: string, value: string | null): void {
  if (value === null || value === "") params.delete(key);
  else params.set(key, value);
}
