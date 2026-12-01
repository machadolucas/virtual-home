import { requireSessionPage } from "@/server/auth/session";
import { historyFilterQuery } from "@/server/queries/maintenance/history";
import HistoryContent from "@/app/(app)/history/HistoryContent";
import { RecordSurface } from "@/features/records/RecordSurface";
export default async function CompletionPage(props:{params:Promise<{id:string}>;searchParams:Promise<Record<string,string|string[]|undefined>>}) {
 const {id}=await props.params;await requireSessionPage(`/history/completions/${id}`);
 const search = await props.searchParams;
 return <><HistoryContent searchParams={props.searchParams}/><RecordSurface href={`/history/completions/${id}`} hub={`/history${historyFilterQuery(search)}`} title="Recorded completion"><HistoryContent searchParams={Promise.resolve({...search,completion:id})}/></RecordSurface></>;
}
