"use client";
import type { Route } from "next";
/**
 * History filters.
 *
 * The URL holds the committed filters, so a view is shareable and survives a reload.
 * Pending selections also appear immediately and build on each other while the route loads.
 */
import { startTransition, useId, useOptimistic, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronDown, Filter } from "lucide-react";
import { Button, Checkbox, Field, Input, Select } from "@/ui";
import { focusRing } from "@/ui/cn";
import { isValidLocalDate } from "@/domain/time";
import { formatDate } from "./dueDate";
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
  const [expanded, setExpanded] = useState(false);
  const disclosure = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const [optimistic, showOptimistic] = useOptimistic({ from, to, target, types, query: params.toString() });

  const selectedTarget = targets.find(option => option.value === optimistic.target);
  const targetLabel = optimistic.target ? selectedTarget?.label ?? "Unavailable target" : null;
  const typesLabel = optimistic.types.length === HISTORY_TYPES.length ? "All entry types"
    : HISTORY_TYPES.filter(type => optimistic.types.includes(type)).map(type => HISTORY_TYPE_LABEL[type]).join(", ");
  const summary = [dateSummary(optimistic.from, optimistic.to), targetLabel, typesLabel].filter(Boolean).join(" · ");
  const canClear = optimistic.from || optimistic.to || optimistic.target || new URLSearchParams(optimistic.query).has("type");

  function navigate(filters: Filters & { query: string }) {
    startTransition(() => {
      showOptimistic(filters);
      router.replace((filters.query ? `/history?${filters.query}` : "/history") as Route, { scroll: false });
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
    <div className="rounded-lg border border-line bg-surface px-3">
      <div className="flex items-center gap-2">
        <button
          type="button"
          ref={disclosure}
          aria-label="Filters"
          aria-describedby={`${panelId}-summary`}
          aria-expanded={expanded}
          aria-controls={panelId}
          className={`flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-sm py-2 text-left ${focusRing}`}
          onClick={() => setExpanded(!expanded)}
        >
          <Filter aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
          <span className="min-w-0 flex-1 sm:flex sm:flex-wrap sm:items-baseline sm:gap-x-3">
            <span className="block text-sm font-medium">Filters</span>
            <span id={`${panelId}-summary`} className="block break-words text-xs text-ink-2">{summary}</span>
          </span>
          <ChevronDown aria-hidden="true" className={`size-4 shrink-0 text-ink-3 ${expanded ? "rotate-180" : ""}`} />
        </button>
        {canClear ? (
          <Button variant="ghost" size="sm" className="min-h-11" onClick={() => {
            disclosure.current?.focus();
            navigate({ query: "", from: null, to: null, target: null, types: DEFAULT_HISTORY_TYPES });
          }}>Clear filters</Button>
        ) : null}
      </div>
      <div id={panelId} hidden={!expanded} className="space-y-3 border-t border-line py-3">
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
                  ...(optimistic.target && !selectedTarget ? [{ value: optimistic.target, label: "Unavailable target" }] : []),
                  ...targets,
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
      </div>
    </div>
  );
}

function dateSummary(from: string | null, to: string | null): string | null {
  const label = (value: string) => isValidLocalDate(value) ? formatDate(value) : value;
  if (from && to) return from === to ? label(from) : `${label(from)} – ${label(to)}`;
  if (from) return `From ${label(from)}`;
  if (to) return `Through ${label(to)}`;
  return null;
}

function setOrDelete(params: URLSearchParams, key: string, value: string | null): void {
  if (value === null || value === "") params.delete(key);
  else params.set(key, value);
}
