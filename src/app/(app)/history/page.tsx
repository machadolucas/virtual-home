import type { Route } from "next";
import { redirect } from "next/navigation";
import { requireSessionPage } from "@/server/auth/session";
import { historyFilterQuery } from "@/server/queries/maintenance/history";
import HistoryContent from "./HistoryContent";
export default async function HistoryPage(props:{searchParams:Promise<Record<string,string|string[]|undefined>>}) {
  await requireSessionPage("/history"); const search=await props.searchParams;
  if(typeof search.completion === "string" && search.completion) {
    redirect(`/history/completions/${encodeURIComponent(search.completion)}${historyFilterQuery(search)}` as Route);
  }
  return <HistoryContent {...props}/>;
}
