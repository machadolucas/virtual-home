"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { libraryHref, type LibraryCategory } from "./libraryCategory";
import { Button } from "@/ui";

export function DocumentLibrarySearch({ query, category }: { query: string; category: LibraryCategory }) {
  const router = useRouter();
  const [draft, setDraft] = useState(query);
  const [pending, startTransition] = useTransition();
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

  return (
    <form action="/documents" method="get" role="search" aria-label="Document library" className="flex flex-wrap gap-2"
      onSubmit={event => {
        event.preventDefault();
        const words = draft.trim();
        submitted.current = words;
        startTransition(() => router.push(libraryHref(words, category), { scroll: false }));
      }}>
      {category !== "all" && <input type="hidden" name="category" value={category} />}
      <input name="q" aria-label="Search documents" value={draft} onChange={event => setDraft(event.target.value)}
        maxLength={200} placeholder={category === "house" ? "Search title, drawing type or PDF text" : category === "service" ? "Equipment, provider or record number" : "Search title, equipment or PDF text"}
        className="min-h-11 min-w-0 flex-1 rounded-md border border-line bg-surface px-3" />
      <Button type="submit" variant="secondary" aria-busy={pending}>{pending ? "Searching…" : "Search"}</Button>
    </form>
  );
}
