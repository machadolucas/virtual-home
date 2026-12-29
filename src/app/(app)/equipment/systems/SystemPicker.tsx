"use client";

import { Search } from "lucide-react";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { Button, Input, cn } from "@/ui";

export interface PickerOption {
  value: string;
  label: string;
  hint: string;
  coverageRoomId?: string | null;
}

/** Limit bulk changes to the rows on screen. Never silently take just the first N matches. */
export function SystemPicker({
  label, placeholder, options, selected, limit, onChange, scope,
}: {
  label: string;
  placeholder: string;
  options: readonly PickerOption[];
  selected: string[];
  limit: number;
  onChange: (selection: string[]) => void;
  scope?: { controls: ReactNode; ids: ReadonlySet<string> };
}) {
  const [browseQuery, setBrowseQuery] = useState("");
  const [reviewQuery, setReviewQuery] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const query = onlySelected ? reviewQuery : browseQuery;
  const setQuery = onlySelected ? setReviewQuery : setBrowseQuery;
  const list = useRef<HTMLDivElement>(null);
  const ids = new Set(selected);
  const matches = useMemo(() => {
    const terms = searchTerms(query);
    return options.filter((item) => matchesSearchTerms(terms, [item.label, item.hint]));
  }, [options, query]);
  const shown = onlySelected ? matches.filter((item) => ids.has(item.value))
    : scope ? matches.filter(item => scope.ids.has(item.value)) : matches;
  const visible = new Set(shown.map((item) => item.value));
  const hiddenCount = selected.filter((id) => !visible.has(id)).length;
  const allChecked = shown.length > 0 && shown.length + hiddenCount === ids.size;
  const exceedsLimit = shown.length + hiddenCount > limit;

  function resetScroll() {
    if (list.current) list.current.scrollTop = 0;
  }

  return (
    <div className="flex flex-col gap-2">
      {!onlySelected && scope?.controls}
      <Input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        icon={<Search aria-hidden="true" />}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          resetScroll();
        }}
        className="min-h-11 md:min-h-9"
      />
      <div className="flex flex-wrap items-center justify-between gap-1">
        <Button
          size="sm"
          className="min-h-11 md:min-h-8"
          variant={onlySelected ? "primary" : "secondary"}
          aria-pressed={onlySelected}
          onClick={() => {
            // Every review begins with all checks visible. Keep the original
            // search for another pass through the full list.
            setReviewQuery("");
            setOnlySelected(!onlySelected);
            resetScroll();
          }}
        >
          Selected only
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="min-h-11 md:min-h-8"
          disabled={!shown.length || (!allChecked && exceedsLimit)}
          onClick={() => onChange(allChecked
            ? selected.filter((id) => !visible.has(id))
            : [...new Set([...selected, ...visible])])}
        >
          {allChecked ? "Clear" : "Select"} {shown.length} shown
        </Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <p role="status" className="text-xs leading-5 text-ink-3">
          {ids.size} selected{hiddenCount > 0 && ` · ${hiddenCount} hidden by filters`}
          {ids.size >= limit ? ` · Limit of ${limit} reached`
            : exceedsLimit ? ` · Narrow the search to select up to ${limit - ids.size} more` : ""}
        </p>
        {hiddenCount > 0 && (
          <Button size="sm" variant="ghost" className="min-h-11 px-1 text-accent-text md:min-h-8"
            onClick={() => onChange(selected.filter(id => visible.has(id)))}>
            Deselect {hiddenCount} hidden
          </Button>
        )}
      </div>
      <div ref={list} className="h-[clamp(10rem,30dvh,18rem)] divide-y divide-line overflow-y-auto rounded-md border border-line">
        {shown.map(({ value, label, hint }) => {
          const checked = ids.has(value);
          return (
            <label key={value} className={cn(
              "flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 hover:bg-surface-3",
              "focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-ring",
              "has-disabled:cursor-default has-disabled:opacity-55",
              checked && "bg-surface-2",
            )}>
              <input
                type="checkbox"
                className="size-4 shrink-0 accent-accent"
                checked={checked}
                disabled={!checked && ids.size >= limit}
                onChange={() => onChange(checked
                  ? selected.filter((id) => id !== value)
                  : [...selected, value])}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="block text-sm font-medium text-ink">{label}</span>
                <span className="block text-xs leading-5 text-ink-3">{hint}</span>
              </span>
            </label>
          );
        })}
        {shown.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-ink-2">
            {onlySelected && !ids.size ? "Nothing selected yet." : "No matches."}
            <Button size="sm" onClick={() => {
              setOnlySelected(false); setReviewQuery(""); setBrowseQuery(""); resetScroll();
            }}>
              {scope ? "Reset search" : "Show all"}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
