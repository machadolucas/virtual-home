import "server-only";
/**
 * `GET /api/search?q=…` — the header search's index.
 *
 * Deliberately not a search engine: one `LIKE` per table over the columns a household member
 * would actually type, each capped, each result carrying the href that opens the thing. SQLite's
 * FTS5 would be the answer at a hundred thousand rows; at this size it would be a second copy of
 * the data to keep in sync for no measurable gain.
 *
 * Two rules from CLAUDE.md shape it:
 *  - **Rule 2**: `authed()` wraps the handler, so an unauthenticated caller gets 401 and never a
 *    hint about what exists in the house.
 *  - **Nothing is invented.** A group with no matches is absent, and a group that hit the cap says
 *    so with `hasMore` rather than implying it showed everything. It does not claim a total: that
 *    would need a second count query per table to be true, and "there are more" is the only part
 *    the reader can act on.
 */
import { and, asc, desc, eq, like, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { findSectionDestination } from "@/ui/shell/sectionDestinations";
import type { Db } from "@/db/client";
import { documentFormat, matchingPdfPages } from "./documents";
import { locationRecordHref, mappedHouseLocations } from "./houseLocations";
import { equipmentDirectoryLocationId } from "./equipmentHouse";
import { loadMembers } from "@/server/queries/maintenance/context";
import { householdTimezone } from "@/server/queries/settings/household";
import { recordedOutcome, recordedWhen, recordedWho } from "@/features/maintenance/recordedWork";
import { ASSET_STATUS_LABEL } from "@/features/assets/labels";
import { asset, location, maintenancePlan, maintenanceOccurrence, completion, part, procedure, project, serviceProvider, storagePlace } from "@/db/schema";

/** Per-group cap. Eight is what the header surface can show without becoming a page of its own. */
const PER_GROUP = 8;
const MIN_QUERY = 2;

export const SEARCH_GROUP_LABELS = {
  sections: "Go to section",
  equipment: "Equipment",
  supplies: "Supplies",
  rooms: "Places",
  projects: "Projects",
  procedures: "Procedures",
  plans: "Maintenance plans",
  tasks: "Tasks",
  history: "Completed work",
  providers: "Providers",
  documents: "Documents",
} as const;

export type SearchGroupKind = keyof typeof SEARCH_GROUP_LABELS;
export function isSearchGroupKind(value: string | undefined): value is SearchGroupKind {
  return value !== undefined && Object.hasOwn(SEARCH_GROUP_LABELS, value);
}

export interface SearchHit {
  id: string;
  label: string;
  secondary: string | null;
  href: string;
}

export interface SearchGroup {
  kind: SearchGroupKind;
  label: string;
  hits: SearchHit[];
  /** True when the cap cut the list, so the UI can say "narrow it" instead of "that is all". */
  hasMore: boolean;
}

/** `LIKE` with the wildcards applied and the user's own `%`/`_` neutralised. */
function contains(column: Parameters<typeof like>[0], query: string): SQL {
  const escaped = query.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return sql`${column} LIKE ${`%${escaped}%`} ESCAPE '\\'`;
}

export function searchRecords(db: Db, query: string, options: { limit?: number; offset?: number; kind?: string } = {}): SearchGroup[] {
  query = query.trim().slice(0, 200);
  if (query.length < MIN_QUERY) return [];
  const limit = Math.min(50, Math.max(1, options.limit ?? PER_GROUP));
  const offset = Math.max(0, options.offset ?? 0);
  const groups: SearchGroup[] = [];

  const terms = [...new Set(query.split(/\s+/))];
  function matchesFields(...fields: Parameters<typeof contains>[0][]) {
    return and(...terms.map(term => or(...fields.map(field => contains(field, term)))));
  }

  const collect = (kind: SearchGroupKind, load: () => SearchHit[]): void => {
    if (options.kind && kind !== options.kind) return;
    const hits = load();
    if (!hits.length) return;
    // One row over the cap was fetched purely to answer "is there more".
    groups.push({ kind, label: SEARCH_GROUP_LABELS[kind], hits: hits.slice(0, limit), hasMore: hits.length > limit });
  };

  // Exact destination terms open a section even in an empty household. A record search such
  // as “filter instructions” should keep returning matching records in their usual order.
  const destination = findSectionDestination(query);
  if (destination && offset === 0) {
    collect("sections", () => [{
      id: destination.href,
      href: destination.href,
      label: destination.label,
      secondary: destination.blurb,
    }]);
  }

  // Equipment: the nameplate fields, because "which humidifier was it" is usually answered by a
  // model number rather than by the name someone typed a year ago.
  collect("equipment", () =>
    db
      .select({
        id: asset.id,
        name: asset.name,
        manufacturer: asset.manufacturer,
        modelName: asset.modelName,
        assignedLocationId: asset.locationId,
        locationName: location.name,
        locationKind: location.kind,
        status: asset.status,
        replacedByAssetId: asset.replacedByAssetId,
      })
      .from(asset)
      .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
      .where(matchesFields(asset.name, asset.manufacturer, asset.modelName, asset.serialNumber, asset.productCode, location.name))
      .orderBy(
        sql`case when ${asset.name} = ${query} collate nocase then 0 when ${contains(asset.name, query)} then 1 else 2 end`,
        asc(asset.name),
        // Prefer the unit in service when a replacement inherits the old name.
        sql`case when ${asset.replacedByAssetId} is null and ${asset.status} = 'installed' then 0 else 1 end`,
        asc(asset.id),
      )
      .limit(limit + 1)
      .offset(offset)
      .all()
      .map((row) => ({
        id: row.id,
        label: row.name,
        secondary: [
          row.replacedByAssetId ? "Replaced" : ASSET_STATUS_LABEL[row.status],
          row.locationName && !row.assignedLocationId
            ? `${row.locationKind === "floor" ? "Map level" : "Mapped room"} · ${row.locationName}` : row.locationName,
          [row.manufacturer, row.modelName].filter(Boolean).join(" "),
        ].filter(Boolean).join(" · "),
        href: `/equipment/${row.id}`,
      })),
  );

  collect("supplies", () =>
    db
      .select({
        id: part.id,
        name: part.name,
        manufacturer: part.manufacturer,
        productCode: part.productCode,
        spec: part.spec,
        shelf: storagePlace.name,
        room: location.name,
      })
      .from(part)
      .leftJoin(storagePlace, eq(storagePlace.id, part.defaultStoragePlaceId))
      .leftJoin(location, eq(location.id, storagePlace.locationId))
      .where(matchesFields(part.name, part.manufacturer, part.productCode, part.ean, part.spec, storagePlace.name, location.name))
      .orderBy(asc(part.name), asc(part.id))
      .limit(limit + 1)
      .offset(offset)
      .all()
      .map((row) => ({
        id: row.id,
        label: row.name,
        secondary: [[row.manufacturer, row.productCode, row.spec].filter(Boolean).join(" "), row.shelf, row.room].filter(Boolean).join(" · ") || null,
        href: `/supplies/${row.id}`,
      })),
  );

  collect("rooms", () => {
    const parent = alias(location, "parent_place");
    const rows = db
      .select({
        id: location.id,
        name: location.name,
        kind: location.kind,
        parentName: parent.name,
      })
      .from(location)
      .leftJoin(parent, eq(parent.id, location.parentId))
      .where(contains(location.name, query))
      .orderBy(asc(location.name), asc(location.id))
      .limit(limit + 1)
      .offset(offset)
      .all();
    const mapped = mappedHouseLocations(db, rows.map(row => row.id));
    return rows.map(row => ({
      id: row.id,
      label: row.name,
      secondary: [row.parentName, !mapped.has(row.id) && row.kind !== "property" ? "Equipment list" : null].filter(Boolean).join(" · ") || null,
      href: locationRecordHref(row, mapped),
    }));
  });

  collect("projects", () =>
    db
      .select({ id: project.id, name: project.name, status: project.status })
      .from(project)
      .where(contains(project.name, query))
      .orderBy(asc(project.name), asc(project.id))
      .limit(limit + 1)
      .offset(offset)
      .all()
      .map((row) => ({
        id: row.id,
        label: row.name,
        secondary: row.status,
        href: `/projects/${row.id}`,
      })),
  );

  collect("procedures", () =>
    db
      .select({ id: procedure.id, title: procedure.title })
      .from(procedure)
      .where(contains(procedure.title, query))
      .orderBy(asc(procedure.title), asc(procedure.id))
      .limit(limit + 1)
      .offset(offset)
      .all()
      .map((row) => ({ id: row.id, label: row.title, secondary: null, href: `/procedures/${row.id}` })),
  );

  collect("plans", () =>
    db
      .select({ id: maintenancePlan.id, title: maintenancePlan.title })
      .from(maintenancePlan)
      .where(contains(maintenancePlan.title, query))
      .orderBy(asc(maintenancePlan.title), asc(maintenancePlan.id))
      .limit(limit + 1)
      .offset(offset)
      .all()
      .map((row) => ({ id: row.id, label: row.title, secondary: null, href: `/plans/${row.id}` })),
  );

  collect("tasks", () =>
    db.select({
      id: maintenanceOccurrence.id,
      title: maintenanceOccurrence.title,
      date: maintenanceOccurrence.dueDate,
      status: maintenanceOccurrence.status,
    }).from(maintenanceOccurrence)
      .where(contains(maintenanceOccurrence.title, query))
      .orderBy(asc(maintenanceOccurrence.title), asc(maintenanceOccurrence.id))
      .limit(limit + 1).offset(offset).all()
      .map(row => ({
        id: row.id,
        label: row.title,
        secondary: `${row.date} · ${row.status}`,
        href: `/tasks/${row.id}`,
      })),
  );
  collect("history", () => {
    const completedWork = db.select({
      id: completion.id, title: maintenanceOccurrence.title,
      date: completion.completedLocalDate, atMs: completion.completedAtMs, precision: completion.completedAtPrecision,
      outcome: completion.outcome, voidedAtMs: completion.voidedAtMs,
      performerId: completion.performedByUserId, providerName: serviceProvider.name, recorderId: completion.recordedBy,
    }).from(completion)
      .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, completion.occurrenceId))
      .leftJoin(serviceProvider, eq(serviceProvider.id, completion.performedByProviderId))
      .where(or(contains(maintenanceOccurrence.title, query), contains(completion.notes, query)))
      .orderBy(desc(completion.completedAtMs), asc(completion.id)).limit(limit + 1).offset(offset).all();
    if (!completedWork.length) return [];
    const tz = householdTimezone(db);
    const members = loadMembers(db, { includeInactive: true });
    return completedWork.map((row) => ({
      id: row.id, label: row.title, href: `/history/completions/${row.id}`,
      secondary: [
        recordedOutcome(row.outcome, row.voidedAtMs), recordedWhen(row.precision, row.date, row.atMs, tz),
        recordedWho(members, row.performerId, row.providerName, row.recorderId),
      ].join(" · "),
    }));
  });
  collect("providers", () => db
    .select({ id: serviceProvider.id, name: serviceProvider.name, trade: serviceProvider.trade, archivedAtMs: serviceProvider.archivedAtMs })
    .from(serviceProvider)
    .where(or(
      contains(serviceProvider.name, query), contains(serviceProvider.trade, query), contains(serviceProvider.contactName, query),
      contains(serviceProvider.phone, query), contains(serviceProvider.email, query),
    ))
    .orderBy(asc(serviceProvider.name), asc(serviceProvider.id)).limit(limit + 1).offset(offset).all()
    .map((row) => ({
      id: row.id, label: row.name, href: `/providers/${row.id}`,
      secondary: [row.trade, row.archivedAtMs !== null ? "Archived" : null].filter(Boolean).join(" · ") || null,
    })));
  collect("documents", () => {
    const pattern = `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const docs = db.all<{ id: string; label: string; mime: string | null; recordType: string | null; matchPage: number | null }>(sql`
      WITH pageHits AS (${matchingPdfPages(query)})
      SELECT id, label, mime, recordType, matchPage FROM (
        SELECT a.id, COALESCE(NULLIF(a.caption,''),a.original_filename) AS label, a.mime AS mime, NULL AS recordType, pageHits.matchPage
        FROM attachment a
        LEFT JOIN pageHits ON pageHits.id=a.id
        WHERE a.caption LIKE ${pattern} ESCAPE '\\' OR a.original_filename LIKE ${pattern} ESCAPE '\\'
          OR pageHits.id IS NOT NULL
          OR EXISTS (
            SELECT 1 FROM attachment_link al JOIN asset e ON e.id=al.entity_id
            WHERE al.attachment_id=a.id AND al.entity_kind='asset'
              AND (e.name LIKE ${pattern} ESCAPE '\\' OR e.manufacturer LIKE ${pattern} ESCAPE '\\'
                OR e.model_name LIKE ${pattern} ESCAPE '\\'
                OR (COALESCE(e.manufacturer,'') || ' ' || COALESCE(e.model_name,'')) LIKE ${pattern} ESCAPE '\\')
          )
        UNION ALL
        SELECT s.id, COALESCE(NULLIF(s.document_no,''),replace(s.kind,'_',' ')) AS label, NULL AS mime, replace(s.kind,'_',' ') AS recordType, NULL AS matchPage
        FROM service_document s WHERE s.document_no LIKE ${pattern} ESCAPE '\\' OR s.kind LIKE ${pattern} ESCAPE '\\' OR s.notes LIKE ${pattern} ESCAPE '\\'
      ) ORDER BY label, id LIMIT ${limit + 1} OFFSET ${offset}
    `);
    return docs.map(row => ({
      id: row.id, label: row.label, href: row.matchPage ? `/documents/${row.id}?page=${row.matchPage}` : `/documents/${row.id}`,
      secondary: row.matchPage ? `PDF · Page ${row.matchPage}` : row.mime ? documentFormat(row.mime) : row.recordType,
    }));
  });

  return groups;
}
