"use client";
import { useEffect, useState } from "react";
import type { ProjectLinkEntityKind } from "@/db/schema/infrastructure";
import { Button, Input, Select } from "@/ui";

type Kind = ProjectLinkEntityKind | "project";
export type RecordCandidate = { id: string; label: string };
type Candidates = { candidates: RecordCandidate[]; hasMore: boolean };
const REQUEST_TIMEOUT_MS = 10_000;

export function RecordPicker({ kind, value, onChange, id }: {
  kind: Kind;
  value: RecordCandidate | null;
  onChange: (value: RecordCandidate | null) => void;
  id?: string;
}) {
  const [search, setSearch] = useState({ kind, query: "", offset: 0, version: 0 });
  const [response, setResponse] = useState<{ version: number; data: Candidates | null } | null>(null);
  if (search.kind !== kind) {
    // Results and page position belong to the record kind. Keep the search text.
    setSearch({ kind, query: search.query, offset: 0, version: search.version + 1 });
  }
  const { query, offset, version } = search;
  const current = response?.version === version ? response : null;
  const data = current?.data;
  const selectedInResults = data?.candidates.some((record) => record.id === value?.id);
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
    <Input id={id} type="search" aria-label="Search records" placeholder="Search by name…" value={query}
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
      <Select ariaLabel="Matching record" value={value?.id ?? ""} onValueChange={(id) => {
        const record = data.candidates.find((candidate) => candidate.id === id);
        if (record) onChange(record);
      }} options={data.candidates.map((record) => ({ value: record.id, label: record.label }))}
        placeholder={data.candidates.length ? value && !selectedInResults ? "Choose another record…" : "Choose a record…" : "No matching records"} />
      {(offset > 0 || data.hasMore) && <div className="flex gap-2">
        {offset > 0 && <Button variant="ghost" size="sm" onClick={() => searchAt(query, Math.max(0, offset - 25))}>Previous</Button>}
        {data.hasMore && <Button variant="ghost" size="sm" onClick={() => searchAt(query, offset + 25)}>More results</Button>}
      </div>}
    </>}
    {value && <div className="flex flex-wrap items-center gap-2">
      {!selectedInResults && <p className="text-sm">Selected <strong>{value.label}</strong></p>}
      <Button variant="ghost" size="sm" onClick={() => onChange(null)}>Clear selection</Button>
    </div>}
  </div>;
}
