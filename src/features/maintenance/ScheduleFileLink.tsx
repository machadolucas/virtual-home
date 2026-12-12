"use client";
import type { Route } from "next";
import Link from "next/link";
import { usePreviousRecordView } from "@/features/records/RecordSurface";
import { citedFileHref } from "./fileScheduleSource";

export function ScheduleFileLink({ fileId, page, name, fromEquipmentId }: { fileId: string; fromEquipmentId?: string; page: number | null; name: string }) {
  const previous = usePreviousRecordView();
  const source = previous && new URL(previous.source, "https://virtual-home.invalid");
  const fromPage = source?.searchParams.get("page") ?? "1";
  const cameFromFile = source?.pathname === citedFileHref(fileId, null) && (page === null || Number(fromPage) === page);
  const sameOrigin = (source?.searchParams.get("fromEquipment") ?? undefined) === fromEquipmentId;
  const href = cameFromFile && previous && sameOrigin ? previous.source : citedFileHref(fileId, page, fromEquipmentId);
  return (
    <p className="text-sm text-ink-2 [overflow-wrap:anywhere]">Source · <Link href={href as Route} scroll={false}
      className="inline-flex min-h-11 items-center text-accent-text underline md:min-h-8">
      {name}{page !== null && ` · page ${page}`}
    </Link></p>
  );
}
