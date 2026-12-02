"use client";

import { useEffect, useOptimistic, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { libraryHref, readDrawingType, type LibraryCategory } from "./libraryCategory";
import { HOUSE_DOCUMENT_LABELS, HOUSE_DOCUMENT_TYPES, type HouseDocumentType } from "@/domain/houseDocuments";
import { Button } from "@/ui";

export function DocumentLibrarySearch({ query, category, drawing }: { query: string; category: LibraryCategory; drawing?: HouseDocumentType }) {
  const router = useRouter();
  const [draft, setDraft] = useState(query);
  const [pending, startTransition] = useTransition();
  const [selectedDrawing, showDrawing] = useOptimistic(drawing);
  const submitted = useRef(query);

  // A result can arrive while the user is already typing the next search.
  // Only an external navigation (for example Clear search) replaces that input.
  useEffect(() => {
    if (!pending && submitted.current !== query) {
      submitted.current = query;
      setDraft(query);
    }
  }, [pending, query]);

  useEffect(() => {
    function restoreSearch() {
      if (location.pathname !== "/documents") return;
      const restored = new URLSearchParams(location.search).get("q") ?? "";
      submitted.current = restored;
      setDraft(restored);
    }
    window.addEventListener("popstate", restoreSearch);
    return () => window.removeEventListener("popstate", restoreSearch);
  }, []);

  function apply(type?: HouseDocumentType) {
    const words = draft.trim();
    submitted.current = words;
    startTransition(() => {
      showDrawing(type);
      router.push(libraryHref(words, category, 1, type), { scroll: false });
    });
  }

  return (
    <form action="/documents" method="get" role="search" aria-label="Document library" className="flex flex-wrap gap-2"
      onSubmit={event => {
        event.preventDefault();
        apply(readDrawingType(new FormData(event.currentTarget).get("drawing")));
      }}>
      {category !== "all" && <input type="hidden" name="category" value={category} />}
      <input name="q" aria-label="Search documents" value={draft} onChange={event => setDraft(event.target.value)}
        maxLength={200} placeholder={category === "house" ? "Search title, drawing type or PDF text" : category === "service" ? "Equipment, provider or record number" : "Search title, equipment or PDF text"}
        className={`min-h-11 min-w-0 flex-1 rounded-md border border-line bg-surface px-3${category === "house" ? " basis-44" : ""}`} />
      {category === "house" && <label className="flex items-center gap-2 text-sm text-ink-2">
        Drawing type
        <select name="drawing" value={selectedDrawing ?? ""} onChange={event => apply(readDrawingType(event.currentTarget.value))}
          className="min-h-11 max-w-full rounded-md border border-line bg-surface px-2 text-ink">
          <option value="">All drawing types</option>
          {HOUSE_DOCUMENT_TYPES.map(type => <option key={type} value={type}>{HOUSE_DOCUMENT_LABELS[type]}</option>)}
        </select>
      </label>}
      <Button type="submit" variant="secondary" aria-busy={pending}>{pending ? "Searching…" : "Search"}</Button>
    </form>
  );
}
