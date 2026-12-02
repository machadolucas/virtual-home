"use client";

import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { usePreviousRecordView } from "@/features/records/RecordSurface";

function sourceLabel(source: string) {
  const { pathname: path, searchParams } = new URL(source, "https://virtual-home.invalid");
  if (path === "/documents") {
    if (searchParams.get("q")) return "Back to document results";
    if (searchParams.get("category") === "house") return "Back to house documents";
    if (searchParams.get("category") === "manuals") return "Back to manuals";
    if (searchParams.get("category") === "service") return "Back to service records";
    return "Back to Documents";
  }
  if (path === "/plans/new" && searchParams.has("filePage")) return "Back to schedule draft";
  if (path.startsWith("/documents/")) return "Back to previous document";
  if (path.startsWith("/equipment/")) return "Back to equipment";
  return "Back to previous view";
}

export function DocumentBack() {
  const previous = usePreviousRecordView();
  const style = "inline-flex min-h-11 w-fit items-center gap-1 text-sm font-medium text-accent-text underline-offset-2 hover:underline";
  return previous ? (
    <button type="button" className={style} onClick={previous.back}>
      <ArrowLeft aria-hidden="true" className="size-4" />{sourceLabel(previous.source)}
    </button>
  ) : (
    <Link href="/documents" replace scroll={false} className={style}>Document library</Link>
  );
}
