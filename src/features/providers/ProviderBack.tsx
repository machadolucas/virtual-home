"use client";

import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { usePreviousRecordView } from "@/features/records/RecordSurface";

function backLabel(source: string) {
  const { pathname } = new URL(source, "https://virtual-home.invalid");
  if (pathname.startsWith("/tasks/")) return "Back to task";
  if (pathname.startsWith("/plans/")) return "Back to maintenance plan";
  if (pathname.startsWith("/equipment/")) return "Back to equipment";
  if (pathname.startsWith("/history/completions/")) return "Back to recorded work";
  if (pathname.startsWith("/documents/")) return "Back to document";
  if (pathname === "/providers") return "Back to providers";
  if (pathname === "/search") return "Back to search results";
  return "Back to previous view";
}

export function ProviderBack() {
  const previous = usePreviousRecordView();
  const style = "inline-flex min-h-11 items-center gap-1 text-sm font-medium normal-case tracking-normal text-accent-text underline-offset-2 hover:underline md:min-h-9";
  return previous
    ? <button type="button" className={style} onClick={previous.back}><ArrowLeft aria-hidden="true" className="size-4" />{backLabel(previous.source)}</button>
    : <Link href="/providers" replace scroll={false} className={style}>Provider directory</Link>;
}
