import { useEffect, useId, useRef, useState } from "react";
import { Plus, Search } from "lucide-react";
import { COMPLETION_MATERIAL_LIMIT } from "@/domain/materialLimits";
import { listCompletionSupplies } from "@/server/actions/maintenance/supplies";
import { Button, Input } from "@/ui";
import { formatQty, suggestedQuantity, type CompletionSupply } from "./materials";

type Results = { choices: CompletionSupply[]; more: boolean } | { error: string };

interface PickerProps {
  occurrenceId: string;
  expectedAccountId: string;
  added: ReadonlySet<string>;
  dated: boolean;
  onAdd: (supply: CompletionSupply) => void;
}

/** Mount only when requested. A search never counts as editing or saving the work. */
export function CompletionSupplyPicker(props: PickerProps) {
  const [open, setOpen] = useState(false);
  const [lastPick, setLastPick] = useState<{
    occurrenceId: string; accountId: string; partId: string; query: string;
  } | null>(null);
  // Keep the search only when undoing the last choice. Reload results so a
  // reopened list never reuses a saved quantity or an earlier stock balance.
  const resume = lastPick && lastPick.occurrenceId === props.occurrenceId &&
    lastPick.accountId === props.expectedAccountId && !props.added.has(lastPick.partId);
  const button = useRef<HTMLButtonElement>(null);
  if (props.added.size >= COMPLETION_MATERIAL_LIMIT) {
    return <p role="status" className="text-sm text-ink-2">Limit of {COMPLETION_MATERIAL_LIMIT} supplies reached.</p>;
  }
  return (
    <div className="space-y-2">
      <Button ref={button} aria-expanded={open} className="min-h-11 md:min-h-9"
        icon={<Plus aria-hidden="true" />} onClick={() => {
          if (open) setLastPick(null);
          setOpen(!open);
        }}>
        {open ? "Close supply list" : "Add supply"}
      </Button>
      {open && <SupplySearch {...props} initialQuery={resume ? lastPick.query : ""} onPick={(supply, query) => {
        setLastPick({ occurrenceId: props.occurrenceId, accountId: props.expectedAccountId, partId: supply.partId, query });
        setOpen(false);
        button.current?.focus({ preventScroll: true });
        props.onAdd(supply);
      }} />}
    </div>
  );
}

function SupplySearch({ occurrenceId, expectedAccountId, added, dated, initialQuery, onPick }: Omit<PickerProps, "onAdd"> & {
  initialQuery: string; onPick: (supply: CompletionSupply, query: string) => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [page, setPage] = useState(0);
  const addedIds = JSON.stringify([...added].sort());
  const search = useRef<HTMLInputElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [results, setResults] = useState<Results | null>(null);
  const prefix = useId();
  useEffect(() => {
    search.current?.focus();
    search.current?.select();
  }, []);
  useEffect(() => {
    let active = true;
    async function read() {
      try {
        const result = await listCompletionSupplies({
          occurrenceId, expectedAccountId, query: query.trim(), page, added: JSON.parse(addedIds) as string[],
        });
        if (!active) return;
        if (result.ok) setResults(result.data);
        else if (result.error === "unauthorized" || result.error === "completion_account_changed") {
          setResults({ error: "Sign back into the account that opened this task to see supplies." });
        } else setResults({ error: "Couldn’t load supplies for this task." });
      } catch {
        if (active) setResults({ error: "Couldn’t connect to load supplies." });
      }
    }
    const timer = setTimeout(() => { void read(); }, query && !page ? 200 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [occurrenceId, expectedAccountId, query, page, addedIds, attempt]);

  function browse(next: number) {
    setResults(null);
    setPage(next);
    search.current?.focus({ preventScroll: true });
    search.current?.scrollIntoView({ block: "nearest" });
  }

  const choices = results && "choices" in results ? results.choices.filter(item => !added.has(item.partId)) : [];
  function group(label: string, rows: CompletionSupply[]) {
    if (!rows.length) return null;
    return <section aria-label={label}>
      <h3 className="text-xs font-medium text-ink-2">{label}</h3>
      <ul className="divide-y divide-line">
        {rows.map(item => {
          const qty = suggestedQuantity(item);
          const descriptionId = `${prefix}-${item.partId}`;
          return <li key={item.partId} className="flex items-center justify-between gap-2 py-2">
            <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
              <span className="font-medium">{item.partName}</span>
              <p id={descriptionId} className="text-xs leading-5 text-ink-2">
                {[item.spec, qty === null ? `Enter amount in ${item.unit}` : `Add ${formatQty(qty, item.unit)}`,
                  !dated && `${formatQty(item.availableMilli, item.unit)} in stock`].filter(Boolean).join(" · ")}
              </p>
            </div>
            <Button className="min-h-11 shrink-0 md:min-h-9" aria-label={`Add ${item.partName}`}
              aria-describedby={descriptionId} onClick={() => onPick(item, query)}>Add</Button>
          </li>;
        })}
      </ul>
    </section>;
  }
  return (
    <div data-supply-search className="space-y-3 rounded-md border border-line p-3">
      <Input ref={search} type="search" inputSize="lg" aria-label="Search supplies" placeholder="Search supplies"
        maxLength={80} icon={<Search aria-hidden="true" />} value={query} onChange={event => {
          setResults(null);
          setPage(0);
          setQuery(event.target.value);
        }} />
      {!results ? <p role="status" className="text-sm text-ink-3">Loading supplies…</p>
        : "error" in results ? (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-sm text-overdue">{results.error}</p>
            <Button onClick={() => { setResults(null); setAttempt(value => value + 1); }}>Retry</Button>
          </div>
        ) : (
          <>
            {group("Saved for this equipment", choices.filter(item => item.suggestedQtyMilli !== null))}
            {group("Supply list", choices.filter(item => item.suggestedQtyMilli === null))}
            {!choices.length && <p role="status" className="text-sm text-ink-2">
              {page ? "No more supplies on this page." : query ? "No other supplies match this search." : "No other supplies to add."}
            </p>}
            {(page > 0 || results.more) && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button className="min-h-11 md:min-h-9" disabled={!page} onClick={() => browse(page - 1)}>Previous</Button>
                <span role="status" className="text-xs text-ink-2">Page {page + 1}</span>
                <Button className="min-h-11 md:min-h-9" disabled={!results.more} onClick={() => browse(page + 1)}>Next</Button>
              </div>
            )}
          </>
        )}
    </div>
  );
}
