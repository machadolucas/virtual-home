"use client";
import type { Route } from "next";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { SearchGroup } from "@/server/queries/search";
import { useIsPhone } from "@/house/hooks/useReducedMotion";
import { Search, X } from "lucide-react";
import { useRecordOpener } from "@/features/records/RecordSurface";
import { isRecordPath } from "@/features/records/navigation";
import { confirmEditorNavigation } from "@/features/forms/unsaved";
import { cn } from "../cn";
import { IconButton } from "../IconButton";
import { Kbd } from "../Kbd";
import { fieldSurface } from "../Input";

export interface GlobalSearchProps {
  /**
   * Registers the input so the shell's `/` shortcut can focus it. Called once
   * on mount with the element (and with `null` on unmount).
   */
  registerInput?: (element: HTMLInputElement | null) => void;
  className?: string;
}

/** Typing pause before a request goes out. Long enough that a fast typist causes one query. */
const DEBOUNCE_MS = 180;
const MIN_QUERY = 2;

/** Keep both buttons for a result on one row. The keyboard walks the same destinations
 * in visual order, including when restoring a previously inspected record. */
function previewOptions(groups: SearchGroup[], query: string) {
  const previews: { href: string; key: string }[] = [];
  const visibleGroups = groups.map(group => {
    // Two units can share one Room link. Match the row and its action as well
    // as the destination, even if a refresh has changed the order of the list.
    function add(href: string, id: string | null, alternate = false) {
      const key = JSON.stringify([group.kind, id, alternate, href]);
      return previews.push({ href, key }) - 1;
    }
    const hits = group.hits.map(hit => {
      const index = add(hit.href, hit.id);
      if (hit.alternate) add(hit.alternate.href, hit.id, true);
      return { hit, index };
    });
    const more = group.hasMore
      ? add(`/search?${new URLSearchParams({ q: query, kind: group.kind })}`, null)
      : null;
    return { ...group, hits, more };
  });
  return { previews, visibleGroups };
}

const EMPTY_PREVIEW = previewOptions([], "");

/**
 * The global search shows grouped results with a destination for each hit.
 * `/api/search` does the matching.
 *
 * Keyboard is the point of a header search, so the whole list is reachable with the arrow keys and
 * `Enter`, and `Escape` closes without navigating. Each option carries a real id and the input
 * points `aria-activedescendant` at the active one — without that, arrow-key movement changes a
 * background colour and is announced to nobody, which is not "reachable".
 *
 * The panel is dismissible as well as openable: it closes on blur and on a click outside, because
 * a `z-50` overlay that only disappears when the query is emptied sits over whatever the user
 * clicked next.
 *
 * The surface never invents a result: it says "no matches", "searching" or "there are more" rather
 * than showing something plausible.
 */
export function GlobalSearch({ registerInput, className }: GlobalSearchProps) {
  const phone = useIsPhone();
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState(EMPTY_PREVIEW);
  /** The query the preview belongs to, so a stale list is never shown as this query's answer. */
  const [resultQuery, setResultQuery] = useState("");
  const [failedQuery, setFailedQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  /**
   * Dismissed by blur, an outside click or `Escape` — as distinct from "there is nothing to show".
   * Kept separate from `query` so tabbing away does not silently erase what was typed.
   */
  const [dismissed, setDismissed] = useState(false);
  const inspectedOption = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const hintId = useId();
  const listId = useId();
  const router = useRouter();
  const rememberOpener = useRecordOpener();

  const trimmed = query.trim();
  const open = trimmed.length > 0 && !dismissed;
  const tooShort = trimmed.length < MIN_QUERY;

  // Everything the surface shows is derived from "which query do the results belong to", rather
  // than from a status the effect writes: a synchronous setState in an effect is both a lint error
  // and a real double render.
  const fresh = !tooShort && resultQuery === trimmed;
  const failed = failedQuery === trimmed;
  const previewStatus = tooShort ? "Keep typing…"
    : fresh ? "No preview matches."
      : failed ? "Search preview unavailable."
        : "Searching…";

  const { visibleGroups, previews } = fresh ? preview : EMPTY_PREVIEW;
  const allResultsHref = tooShort ? null : `/search?q=${encodeURIComponent(trimmed)}`;
  const optionCount = previews.length + (allResultsHref === null ? 0 : 1);
  // Stable per-position ids for the rows announced by the combobox.
  const optionId = (position: number): string => `${listId}-option-${position}`;
  const activeIndex = Math.min(active, Math.max(0, optionCount - 1));
  const activeOptionId = open && optionCount > 0 ? optionId(activeIndex) : undefined;

  useLayoutEffect(() => {
    const viewport = previewRef.current;
    const option = activeOptionId === undefined ? null : document.getElementById(activeOptionId);
    if (!viewport || !option || !viewport.contains(option)) return;
    const bounds = viewport.getBoundingClientRect();
    const row = option.getBoundingClientRect();
    if (row.top < bounds.top) viewport.scrollTop -= bounds.top - row.top;
    else if (row.bottom > bounds.bottom) viewport.scrollTop += row.bottom - bounds.bottom;
  }, [activeOptionId, previews]);

  useEffect(() => {
    if (trimmed.length < MIN_QUERY || dismissed) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await fetch(`/api/search?q=${encodeURIComponent(trimmed)}`, {
            signal: controller.signal,
            headers: { accept: "application/json" },
          });
          if (!res.ok) throw new Error(`search failed: ${res.status}`);
          const body = (await res.json()) as { groups?: SearchGroup[] };
          if (controller.signal.aborted) return;
          const matches = previewOptions(body.groups ?? [], trimmed);
          const position = matches.previews.findIndex(option => option.key === inspectedOption.current);
          setPreview(matches);
          setResultQuery(trimmed);
          setFailedQuery(null);
          setActive(Math.max(0, position));
        } catch (err) {
          if (controller.signal.aborted) return;
          if (err instanceof DOMException && err.name === "AbortError") return;
          setFailedQuery(trimmed);
        }
      })();
    }, DEBOUNCE_MS);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [trimmed, dismissed]);

  const close = useCallback(() => {
    inspectedOption.current = null;
    setQuery("");
    setPreview(EMPTY_PREVIEW);
    setResultQuery("");
    setFailedQuery(null);
    setActive(0);
    setDismissed(false);
  }, []);

  const dismissPreview = useCallback(() => {
    setDismissed(true);
    setResultQuery("");
    setFailedQuery(null);
  }, []);

  // A click that lands anywhere else closes the panel. `pointerdown` rather than `click` so the
  // panel is gone before the thing underneath reacts, and capture so a handler that stops
  // propagation cannot leave the overlay hanging over the page.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const root = rootRef.current;
      if (root !== null && event.target instanceof Node && root.contains(event.target)) return;
      dismissPreview();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, dismissPreview]);

  const go = useCallback(
    (index: number) => {
      const option = previews[index];
      const href = option?.href ?? allResultsHref;
      if (href === null) return;
      const destination = new URL(href, window.location.href);
      if (!confirmEditorNavigation(destination)) return;
      const record = isRecordPath(destination.pathname);
      const systemResult = destination.pathname === "/equipment/systems" &&
        (destination.searchParams.has("system") || destination.searchParams.has("route"));
      const placeResult = (destination.pathname === "/house" && destination.searchParams.has("sel")) ||
        (destination.pathname === "/equipment" && destination.searchParams.has("location"));
      if (record || systemResult || placeResult) {
        // The member may want to inspect a second match. Refocusing fetches fresh records and
        // selects the one just visited if it still matches.
        if (record && inputRef.current) rememberOpener?.(destination.pathname, inputRef.current);
        inspectedOption.current = option?.key ?? null;
        dismissPreview();
      } else {
        close();
      }
      inputRef.current?.blur();
      router.push(href as Route);
    },
    [allResultsHref, close, dismissPreview, previews, rememberOpener, router],
  );

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        close();
        event.currentTarget.blur();
        return;
      }
      if (!open || optionCount === 0) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActive((activeIndex + 1) % optionCount);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActive((activeIndex - 1 + optionCount) % optionCount);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        go(activeIndex);
      }
    },
    [activeIndex, close, go, open, optionCount],
  );

  return (
    <div
      ref={rootRef}
      className={cn("relative min-w-0 flex-1 md:max-w-md", className)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) dismissPreview();
      }}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-3"
      >
        <Search className="size-4" />
      </span>
      <input
        ref={(element) => {
          inputRef.current = element;
          registerInput?.(element);
        }}
        type="text"
        inputMode="search"
        role="combobox"
        aria-expanded={activeOptionId !== undefined}
        aria-controls={activeOptionId !== undefined ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={activeOptionId}
        value={query}
        maxLength={200}
        onChange={(event) => {
          inspectedOption.current = null;
          setQuery(event.target.value);
          setActive(0);
          setDismissed(false);
        }}
        onFocus={() => setDismissed(false)}
        onKeyDown={onKeyDown}
        placeholder={phone ? "Search" : "Search rooms, equipment, supplies…"}
        aria-label="Search the house"
        aria-describedby={hintId}
        autoComplete="off"
        enterKeyHint="search"
        className={cn(fieldSurface, "h-9 pl-8 text-sm md:pr-9", query ? "pr-11" : "pr-2")}
      />
      <span className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-1">
        {query ? (
          <IconButton
            label="Clear search"
            size="sm"
            icon={<X aria-hidden="true" />}
            onClick={() => {
              close();
              inputRef.current?.focus();
            }}
          />
        ) : (
          <span aria-hidden="true" className="hidden md:flex">
            <Kbd>/</Kbd>
          </span>
        )}
      </span>
      <p id={hintId} className="sr-only">
        Press slash to focus search. Type at least two characters. Use the arrow keys and Enter,
        or choose View all results.
      </p>
      {open ? (
        <div
          className={cn(
            "fixed inset-x-2 top-topbar z-50 mt-1.5 rounded-md border border-line",
            "bg-surface p-1.5 text-sm leading-6 text-ink-2 shadow-pop",
            "animate-[vh-pop-in_120ms_var(--vh-ease-out)] md:absolute md:inset-x-0 md:top-full",
          )}
        >
          {visibleGroups.length === 0 && (
            <p role="status" className="px-1.5 py-1 text-xs text-ink-3">
              {previewStatus}
            </p>
          )}
          <div
            id={listId}
            role="listbox"
            aria-label="Search results"
            className="flex max-h-[55dvh] flex-col"
            hidden={tooShort}
          >
            {previews.length > 0 && (
              <div ref={previewRef} role="presentation" className="min-h-0 overflow-y-auto">
                {visibleGroups.map(({ more, ...group }) => (
                  /*
                    A listbox may contain options and groups, nothing else — so the wrappers between
                    this element and each option are marked presentational and the visible headings are
                    hidden from the tree, with their text folded into the group's own name instead.
                  */
                  <div
                    key={group.kind}
                    role="group"
                    aria-label={
                      group.hasMore
                        ? `${group.label}, more match than are listed`
                        : group.label
                    }
                    className="py-0.5"
                  >
                    <p
                      aria-hidden="true"
                      className="px-1.5 text-[10px] font-medium uppercase tracking-wide text-ink-3"
                    >
                      {group.label}
                    </p>
                    <ul role="presentation">
                      {group.hits.map(({ hit, index }) => {
                        const isActive = index === activeIndex;
                        const alternate = hit.alternate;
                        const showContext = Boolean(hit.secondary) &&
                          ["equipment", "systems", "routes", "rooms", "supplies", "plans", "tasks", "history"].includes(group.kind);
                        return (
                          <li key={`${group.kind}:${hit.id}`} role="presentation"
                            className={alternate ? "grid grid-cols-[minmax(0,1fr)_auto] gap-1" : undefined}>
                            <button
                              type="button"
                              id={optionId(index)}
                              role="option"
                              aria-selected={isActive}
                              onMouseDown={(event) => event.preventDefault()}
                              tabIndex={-1}
                              onClick={() => go(index)}
                              className={cn(
                                // 44 px on a phone, where this is a finger target; the compact 32 px
                                // row is for pointer-sized screens only.
                                "flex min-h-11 w-full items-baseline gap-2 rounded px-1.5 text-left md:min-h-8",
                                showContext && "flex-col items-start justify-center gap-0 py-1.5",
                                isActive ? "bg-surface-3 text-ink" : "text-ink hover:bg-surface-3",
                              )}
                            >
                              <span className={showContext ? "w-full whitespace-normal [overflow-wrap:anywhere]" : "min-w-0 flex-1 truncate"}>{hit.label}</span>
                              {hit.secondary ? (
                                <span className={cn("text-xs text-ink-3", showContext ? "w-full whitespace-normal [overflow-wrap:anywhere]" : "max-w-[45%] truncate")}>{hit.secondary}</span>
                              ) : null}
                            </button>
                            {alternate && (
                              <button type="button" role="option" tabIndex={-1}
                                id={optionId(index + 1)} aria-label={alternate.label} aria-selected={activeIndex === index + 1}
                                onMouseDown={event => event.preventDefault()} onClick={() => go(index + 1)}
                                className="min-h-11 rounded px-2 text-xs font-medium text-accent-text hover:bg-surface-3 aria-selected:bg-surface-3 md:min-h-8">
                                {alternate.text}
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    {more !== null ? (
                      <button type="button" role="option" tabIndex={-1}
                        id={optionId(more)} aria-selected={activeIndex === more}
                        onMouseDown={event => event.preventDefault()} onClick={() => go(more)}
                        className="min-h-11 w-full rounded px-1.5 text-left text-xs font-medium text-accent-text hover:bg-surface-3 aria-selected:bg-surface-3 md:min-h-8">
                        View all {group.label.toLowerCase()}
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
            {allResultsHref !== null && (
              <button
                type="button"
                role="option"
                aria-selected={activeIndex === previews.length}
                id={optionId(previews.length)}
                tabIndex={-1}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => go(previews.length)}
                className={cn(
                  "mt-1 min-h-11 w-full shrink-0 rounded px-2 text-left font-medium text-accent-text md:min-h-8",
                  activeIndex === previews.length && "bg-surface-3",
                )}
              >
                View all results
              </button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
