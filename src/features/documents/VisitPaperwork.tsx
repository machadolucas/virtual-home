import type { Db } from "@/db/client";
import { serviceRecordTargets, type ServiceVisit } from "@/server/documents/service";
import { visitPaperwork } from "@/server/queries/documents";
import { VisitFiles } from "./ServiceRecordCreator";

export function VisitPaperwork({ db, visit, readOnly, accountId }: { db: Db; accountId: string; visit: ServiceVisit; readOnly?: boolean }) {
  const papers = visitPaperwork(db, visit);
  const targets = readOnly ? null : { ...serviceRecordTargets(db, visit), accountId };
  if (!papers.length && !targets?.expectedVisit) return null;
  const label = visit.type === "booking" ? "Booking paperwork" : "Work paperwork";
  return <VisitFiles key={visit.id} label={label} initial={papers} targets={targets} />;
}
