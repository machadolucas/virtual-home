"use client";

import { useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { Button, Input } from "@/ui";

export function SearchResultsForm({ query, kind, children }: {
  query: string; kind?: string; children: ReactNode;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <>
      <form action="/search" method="get" role="search" aria-label="Search household records" className="flex gap-2"
        onSubmit={event => {
          event.preventDefault();
          const words = String(new FormData(event.currentTarget).get("q") ?? "").trim();
          const params = new URLSearchParams({ q: words });
          if (kind) params.set("kind", kind);
          startTransition(() => router.push(`/search?${params}`));
        }}>
        {kind && <input type="hidden" name="kind" value={kind} />}
        <Input key={query} name="q" aria-label="Search the house" type="search"
          placeholder="Search household records…" icon={<Search aria-hidden="true" />}
          defaultValue={query} minLength={2} maxLength={200} required />
        <Button type="submit" loading={pending}>{pending ? "Searching…" : "Search"}</Button>
      </form>
      <div role="region" aria-label="Matching records" aria-busy={pending} inert={pending}
        className="flex flex-col gap-5 aria-busy:opacity-60">
        {children}
      </div>
    </>
  );
}
