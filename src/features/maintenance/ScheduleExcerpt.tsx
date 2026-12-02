"use client";
import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";

export interface ScheduleExcerptSource { accountId: string; fileId: string; page: number | null }
interface Handoff extends ScheduleExcerptSource { text: string; origin: string; destination: string }
type Excerpts = {
  offer: (value: Handoff | null) => void;
  take: (source: ScheduleExcerptSource, destination: string) => string | null;
};
const PendingExcerpt = createContext<Excerpts | null>(null);

/** One deliberate selection, in this tab, for one navigation. SessionBoundary unmounts it on sign-out. */
export function ScheduleExcerptProvider({ children }: { children: ReactNode }) {
  const pending = useRef<Handoff | null>(null);
  const excerpts = useMemo<Excerpts>(() => ({
    offer(value) { pending.current = value; },
    take({ accountId, fileId, page }, destination) {
      const value = pending.current;
      if (!value || value.accountId !== accountId || value.fileId !== fileId ||
          value.page !== page || value.destination !== destination) return null;
      pending.current = null;
      return value.text;
    },
  }), []);
  const pathname = usePathname();
  const search = useSearchParams().toString();
  useEffect(() => {
    const url = pathname + (search ? `?${search}` : "");
    const value = pending.current;
    if (value && value.origin !== url && value.destination !== url) pending.current = null;
  }, [pathname, search]);
  return <PendingExcerpt.Provider value={excerpts}>{children}</PendingExcerpt.Provider>;
}

export function useScheduleExcerpt() { return useContext(PendingExcerpt); }
export const SCHEDULE_TITLE_LIMIT = 200;

export function excerptTitle(text: string) {
  return text.trim().replace(/\s+/gu, " ");
}
