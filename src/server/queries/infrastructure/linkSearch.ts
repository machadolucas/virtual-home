import "server-only";
import { asc, desc, sql } from "drizzle-orm";
import { householdTimezone } from "@/server/queries/settings/household";
import { completionLinkFields, describeCompletionLink } from "@/server/queries/maintenance/completionLinks";
import { readTx, type Db } from "@/db/client";
import { completion, infraRoute, location, maintenanceOccurrence, part, project, serviceDocument, type ProjectLinkEntityKind } from "@/db/schema";
import { matchesSearchTerms, searchTerms } from "@/features/search/terms";
import { MEDIUM_LABELS } from "@/features/projects/infraMedium";
import { projectEquipment, projectSystems } from "./projectEquipment";
import { projectRouteLinks, type LinkCandidate } from "./projects";

function projectRoutes(tx: Db, terms: string[]): LinkCandidate[] {
  const mapped = projectRouteLinks(tx);
  // An old run can be relevant to the project even after removal or a model change.
  const rows = tx.select({
    id: infraRoute.id, label: infraRoute.name, medium: infraRoute.medium,
    lifecycle: infraRoute.lifecycle, size: infraRoute.nominalSize,
  }).from(infraRoute).orderBy(asc(infraRoute.name), asc(infraRoute.id)).all();
  const choices: LinkCandidate[] = [];
  for (const row of rows) {
    const hint = mapped.get(row.id)?.hint ?? [
      row.lifecycle === "planned" ? "Planned" : row.lifecycle === "removed" ? "Removed" : "Installed",
      MEDIUM_LABELS[row.medium], row.size, "Unavailable on this map",
    ].filter(Boolean).join(" · ");
    if (matchesSearchTerms(terms, [row.label, hint])) choices.push({ id: row.id, label: row.label, hint });
  }
  return choices;
}

export function searchLinkCandidates(db: Db, kind: ProjectLinkEntityKind | "project", query: string, offset = 0) {
  const needle = `%${query.trim().slice(0, 200).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const cap = 26;
  let rows: LinkCandidate[];
  if (kind === "asset" || kind === "system" || kind === "infra_route") {
    // The full household list fits in memory. Filter across related details before
    // taking the page so a room or marker on a later page can find the right unit.
    const terms = searchTerms(query.slice(0, 200));
    rows = readTx(db, tx => {
      if (kind === "asset") return projectEquipment(tx, undefined, terms);
      if (kind === "system") return projectSystems(tx, undefined, terms);
      return projectRoutes(tx, terms);
    }).slice(offset, offset + cap);
  } else if (kind === "completion") {
    const tz = householdTimezone(db);
    rows = db.select(completionLinkFields).from(completion)
      .innerJoin(maintenanceOccurrence, sql`${maintenanceOccurrence.id} = ${completion.occurrenceId}`)
      .where(sql`(${maintenanceOccurrence.title} LIKE ${needle} ESCAPE '\\' OR CASE WHEN ${completion.completedAtPrecision} = 'month' THEN substr(${completion.completedLocalDate}, 1, 7) ELSE ${completion.completedLocalDate} END LIKE ${needle} ESCAPE '\\')`)
      .orderBy(desc(completion.completedAtMs), asc(completion.id)).limit(cap).offset(offset).all()
      .map(row => ({ id: row.id, label: describeCompletionLink(row, tz).label }));
  }
  else if (kind === "service_document") rows = db.select({ id: serviceDocument.id, label: sql<string>`${serviceDocument.kind} || ' · ' || COALESCE(${serviceDocument.documentNo}, ${serviceDocument.issuedOn}, '')` }).from(serviceDocument).where(sql`(${serviceDocument.documentNo} LIKE ${needle} ESCAPE '\\' OR ${serviceDocument.kind} LIKE ${needle} ESCAPE '\\')`).orderBy(desc(serviceDocument.issuedOn), asc(serviceDocument.id)).limit(cap).offset(offset).all();
  else if (kind === "occurrence") rows = db.select({ id: maintenanceOccurrence.id, label: sql<string>`${maintenanceOccurrence.title} || ' · ' || ${maintenanceOccurrence.dueDate} || ' · ' || ${maintenanceOccurrence.status}` }).from(maintenanceOccurrence).where(sql`${maintenanceOccurrence.title} LIKE ${needle} ESCAPE '\\'`).orderBy(desc(maintenanceOccurrence.createdAtMs), asc(maintenanceOccurrence.id)).limit(cap).offset(offset).all();
  else {
    const table = { location, part, project }[kind];
    rows = db.select({ id: table.id, label: table.name }).from(table).where(sql`${table.name} LIKE ${needle} ESCAPE '\\'`).orderBy(asc(table.name), asc(table.id)).limit(cap).offset(offset).all();
  }
  return { candidates: rows.slice(0, 25), hasMore: rows.length > 25 };
}
