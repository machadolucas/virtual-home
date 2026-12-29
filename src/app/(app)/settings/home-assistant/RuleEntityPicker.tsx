"use client";

import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import type { LinkableEntity } from "@/server/queries/ha/registry";
import { Button, Input } from "@/ui";

type Query = { q: string; page: number };
type Results = { entities: LinkableEntity[]; hasMore: boolean };
type ResponseState = { query: Query } & (Results | { error: string });

/** The chosen identity is independent of the current search, even if it is now hidden in HA. */
export function RuleEntityPicker({
  id, accountId, battery, registryId, label, onChoose, onChanging, describedBy,
}: {
  id: string;
  accountId: string;
  battery: boolean;
  registryId: string;
  label: string;
  onChoose: (entity: LinkableEntity) => void;
  onChanging: (changing: boolean) => void;
  describedBy?: string;
}) {
  const [browsing, setBrowsing] = useState(!registryId);
  const [query, setQuery] = useState<Query>({ q: "", page: 1 });
  const [result, setResult] = useState<ResponseState | null>(null);
  const current = result?.query === query ? result : null;
  const input = useRef<HTMLInputElement>(null);
  const change = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);

  useEffect(() => {
    if (returnFocus.current) {
      (browsing ? input : change).current?.focus();
      returnFocus.current = false;
    }
  }, [browsing]);

  useEffect(() => {
    if (!browsing) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      setResult({ query, error: "Reading search timed out." });
    }, 10_000);
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: query.q, page: String(query.page), battery: battery ? "1" : "0" });
        const response = await fetch(`/api/ha/rule-entities?${params}`, {
          signal: controller.signal, cache: "no-store", headers: { "x-vh-account": accountId },
        });
        if (controller.signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          setResult({ query, error: "Sign back in with the account that opened this rule." });
          return;
        }
        if (!response.ok) throw new Error("search failed");
        const data = await response.json() as Results;
        if (!controller.signal.aborted) setResult({ query, ...data });
      } catch {
        if (!controller.signal.aborted) setResult({ query, error: "Couldn’t load readings." });
      } finally {
        clearTimeout(timeout);
      }
    }, query.q && query.page === 1 ? 180 : 0);
    return () => { controller.abort(); clearTimeout(timer); clearTimeout(timeout); };
  }, [accountId, battery, browsing, query]);

  const page = (next: number) => {
    setQuery({ ...query, page: next });
    input.current?.focus();
  };
  return <>
    {registryId && <div className="flex items-center justify-between gap-2 rounded-md border border-line p-2">
      <span role="status" className="min-w-0 text-sm [overflow-wrap:anywhere]">
        Selected <strong>{label || registryId}</strong>
      </span>
      <Button ref={change} id={browsing ? undefined : id} size="sm" className="min-h-11 shrink-0"
        aria-label={browsing ? "Keep selection" : "Change"}
        aria-expanded={browsing} onClick={() => {
          returnFocus.current = true;
          setQuery({ q: "", page: 1 });
          onChanging(!browsing);
          setBrowsing(!browsing);
        }}>{browsing ? "Keep selection" : "Change"}</Button>
    </div>}
    {browsing && <>
      <Input ref={input} id={id} type="search" maxLength={160} icon={<Search aria-hidden="true" />}
        placeholder="Search by device, room or entity…" aria-describedby={describedBy}
        value={query.q} onChange={event => setQuery({ q: event.target.value, page: 1 })} />
      {!current ? <p role="status" className="text-sm text-ink-3">Finding readings…</p>
        : "error" in current ? <div className="flex flex-wrap items-center gap-2">
          <span role="alert" className="text-sm text-overdue">{current.error}</span>
          <Button size="sm" onClick={() => setQuery({ ...query })}>Retry search</Button>
        </div> : <>
          {current.entities.length === 0
            ? <p role="status" className="text-sm text-ink-2">{query.q ? "No matching readings." :
              battery ? "No battery levels available." : "No readings available."}</p>
            : <ul key={query.page} aria-label="Matching readings"
              className="max-h-52 divide-y divide-line overflow-y-auto overscroll-contain rounded-md border border-line">
              {current.entities.map(entity => {
                const hint = [entity.deviceName, entity.areaName, entity.linkedAssetName, entity.previousAddress && `Previously ${entity.previousAddress}`]
                  .filter(Boolean);
                return <li key={entity.registryId}>
                  <button type="button" className="block min-h-11 w-full px-3 py-2 text-left text-sm hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [overflow-wrap:anywhere]"
                    onClick={() => {
                      returnFocus.current = true;
                      onChoose(entity);
                      onChanging(false);
                      setBrowsing(false);
                    }}>
                    <span className="block font-medium">{entity.name}</span>
                    {entity.name !== entity.entityId && <span className="block text-xs text-ink-2">{entity.entityId}</span>}
                    {hint.length > 0 && <span className="block text-xs leading-5 text-ink-3">{[...new Set(hint)].join(" · ")}</span>}
                  </button>
                </li>;
              })}
            </ul>}
          {(query.page > 1 || current.hasMore) && <div className="flex items-center justify-between gap-2">
            <Button size="sm" className="min-h-11" disabled={query.page === 1} onClick={() => page(query.page - 1)}>Previous</Button>
            <span className="text-xs text-ink-2">Page {query.page}</span>
            <Button size="sm" className="min-h-11" disabled={!current.hasMore} onClick={() => page(query.page + 1)}>Next</Button>
          </div>}
        </>}
    </>}
  </>;
}
