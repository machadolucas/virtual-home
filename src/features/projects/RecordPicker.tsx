"use client";
import { useEffect, useId, useState } from "react";
import type { ProjectLinkEntityKind } from "@/db/schema/infrastructure";
import { Button, Input, cn } from "@/ui";

type Kind = ProjectLinkEntityKind | "project";
export type RecordCandidate = { id: string; label: string; hint?: string };
type Candidates = { candidates: RecordCandidate[]; hasMore: boolean };
const REQUEST_TIMEOUT_MS = 10_000;

export function RecordPicker({ kind, value, onChange, id, linkedIds = [] }: {
  kind: Kind;
  value: RecordCandidate | null;
  onChange: (value: RecordCandidate | null) => void;
  id?: string;
  linkedIds?: readonly string[];
}) {
  const group = useId();
  const [search, setSearch] = useState({ kind, query: "", offset: 0, version: 0 });
  const [response, setResponse] = useState<{ version: number; data: Candidates | null } | null>(null);
  if (search.kind !== kind) {
    // Results and page position belong to the record kind. Keep the search text.
    setSearch({ kind, query: search.query, offset: 0, version: search.version + 1 });
  }
  const { query, offset, version } = search;
  const current = response?.version === version ? response : null;
  const data = current?.data;
  const linked = new Set(linkedIds);
  const searchAt = (query: string, offset: number) => {
    setSearch((previous) => ({ kind, query, offset, version: previous.version + 1 }));
  };

  useEffect(() => {
    const controller = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const debounce = setTimeout(() => {
      deadline = setTimeout(() => {
        controller.abort();
        setResponse({ version, data: null });
      }, REQUEST_TIMEOUT_MS);
      void (async () => {
        try {
          const params = new URLSearchParams({ kind, q: query, offset: String(offset) });
          const reply = await fetch(`/api/project-link-candidates?${params}`, { signal: controller.signal });
          if (!reply.ok) throw new Error("Record search unavailable");
          const data = await reply.json() as Candidates;
          if (!controller.signal.aborted) setResponse({ version, data });
        } catch {
          if (!controller.signal.aborted) setResponse({ version, data: null });
        } finally {
          clearTimeout(deadline);
        }
      })();
    }, 150);
    return () => {
      clearTimeout(debounce);
      clearTimeout(deadline);
      controller.abort();
    };
  }, [kind, query, offset, version]);

  return <div className="flex flex-col gap-2">
    <Input id={id} type="search" aria-label="Search records" value={query}
      placeholder={kind === "asset" ? "Search by name, room, model or symbol…" :
        kind === "system" ? "Search by name, type or equipment…" : "Search by name…"}
      onChange={(event) => searchAt(event.target.value, 0)}
      onKeyDown={(event) => {
        // Search already runs as the query changes. Enter here must not submit an enclosing link form.
        if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229)
          event.preventDefault();
      }} maxLength={200} />
    {!current ? <p role="status" className="text-xs text-ink-3">Loading records…</p> : !data ? (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-overdue">Records could not be loaded.</p>
        <Button variant="secondary" size="sm" onClick={() => searchAt(query, offset)}>Retry record search</Button>
      </div>
    ) : <>
      {data.candidates.length === 0 ? <p role="status" className="text-sm text-ink-3">No matching records</p> :
        <div key={version} role="radiogroup" aria-label="Matching records"
          className="max-h-52 divide-y divide-line overflow-y-auto overscroll-contain rounded-md border border-line">
          {data.candidates.map(record => {
            const selected = record.id === value?.id;
            const alreadyLinked = linked.has(record.id);
            return <label key={record.id} className={cn(
              "flex min-h-11 items-center gap-3 px-3 py-2 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring",
              selected && "bg-surface-2",
              alreadyLinked ? "text-ink-3" : "cursor-pointer hover:bg-surface-2",
            )}>
              <input type="radio" name={group} checked={selected} disabled={alreadyLinked}
                onChange={() => onChange(record)} className="size-4 shrink-0 accent-accent" />
              <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
                <span className="block font-medium">{record.label}</span>
                {record.hint && <span className="block text-xs leading-5 text-ink-2">{record.hint}</span>}
              </span>
              {alreadyLinked && <span className="text-xs">Linked</span>}
            </label>;
          })}
        </div>}
      {(offset > 0 || data.hasMore) && <div className="flex gap-2">
        {offset > 0 && <Button variant="ghost" size="sm" onClick={() => searchAt(query, Math.max(0, offset - 25))}>Previous</Button>}
        {data.hasMore && <Button variant="ghost" size="sm" onClick={() => searchAt(query, offset + 25)}>More results</Button>}
      </div>}
    </>}
    {value && <div className="flex flex-wrap items-center justify-between gap-2">
      <div role="status" className="min-w-0 [overflow-wrap:anywhere]">
        <p className="text-sm">Selected <strong>{value.label}</strong></p>
        {value.hint && <p className="text-xs leading-5 text-ink-2">{value.hint}</p>}
      </div>
      <Button type="button" variant="ghost" size="sm" onClick={() => onChange(null)}>Clear selection</Button>
    </div>}
  </div>;
}
