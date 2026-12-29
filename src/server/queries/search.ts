import "server-only";
/**
 * `GET /api/search?q=…` — the header search's index.
 *
 * Deliberately not a search engine: one `LIKE` per table over the columns a household member
 * would actually type, each capped, each result carrying the href that opens the thing. SQLite's
 * FTS5 would be the answer at a hundred thousand rows; at this size it would be a second copy of
 * the data to keep in sync for no measurable gain.
 *
 * Two rules from AGENTS.md shape it:
 *  - **Rule 2**: `authed()` wraps the handler, so an unauthenticated caller gets 401 and never a
 *    hint about what exists in the house.
 *  - **Nothing is invented.** A group with no matches is absent, and a group that hit the cap says
 *    so with `hasMore` rather than implying it showed everything. It does not claim a total: that
 *    would need a second count query per table to be true, and "there are more" is the only part
 *    the reader can act on.
 */
import { reportedProducts } from "./assets/haProduct";
import { matchesSearchTerms } from "@/features/search/terms";
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, min, not, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { findSectionDestination } from "@/ui/shell/sectionDestinations";
import type { Db } from "@/db/client";
import { supplyLotHref } from "@/features/inventory/filter";
import { documentHitHref } from "@/features/documents/libraryCategory";
import { documentFormat, matchingDocumentEquipment, matchingPdfPages, serviceRecordIndex } from "./documents";
import { locationRecordHref, mappedHouseLocations } from "./houseLocations";
import { equipmentDirectoryLocationId, equipmentHouseSymbols } from "./equipmentHouse";
import { PLACEMENT_SYMBOLS, SYMBOL_LABEL } from "@/house/model/placementSymbols";
import { symbolTerms } from "@/features/assets/houseSymbols";
import { loadMembers } from "@/server/queries/maintenance/context";
import { householdTimezone } from "@/server/queries/settings/household";
import { recordedOutcome, recordedWhen, recordedWho } from "@/features/maintenance/recordedWork";
import { formatDate } from "@/features/maintenance/dueDate";
import { system, systemAsset } from "@/db/schema/assets";
import { equipmentSearchNames } from "./assets/searchNames";
import { equipmentMatchReason } from "@/features/assets/searchNames";
import { searchTerms } from "@/features/search/terms";
import { ASSET_STATUS_LABEL, SYSTEM_KIND_LABEL, SYSTEM_STATUS_LABEL } from "@/features/assets/labels";
import { HOUSE_DOCUMENT_LABELS, HOUSE_DOCUMENT_TERMS, HOUSE_DOCUMENT_TYPES, type HouseDocumentType } from "@/domain/houseDocuments";
import { asset, location, maintenancePlan, maintenanceOccurrence, completion, part, partLot, procedure, project, serviceProvider, storagePlace } from "@/db/schema";

/** Per-group cap. Eight is what the header surface can show without becoming a page of its own. */
const PER_GROUP = 8;
const MIN_QUERY = 2;
const symbolIndex = PLACEMENT_SYMBOLS.map(symbol => symbolTerms(symbol).toLowerCase());

export const SEARCH_GROUP_LABELS = {
  sections: "Go to section",
  equipment: "Equipment",
  systems: "Systems",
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
  collect("equipment", () => {
    const reasons = new Map<string, string>();
    const words = searchTerms(query);
    for (const [id, names] of equipmentSearchNames(db, words.length === 1 && query.includes("."))) {
      const match = equipmentMatchReason(names, words);
      if (match) reasons.set(id, match);
    }
    const products = reportedProducts(db);
    // Skip placement reads for searches unrelated to any saved marker label.
    const symbols = words.some(word => symbolIndex.some(label => label.includes(word)))
      ? equipmentHouseSymbols(db) : null;
    // Allow mixed searches such as "kitchen M123" without including a serial in the text index.
    const context = new Map<string, (string | null)[]>();
    if ((products.size || symbols?.size) && words.length > 1) {
      const equipment = db.select({ id: asset.id, name: asset.name, room: location.name, make: asset.manufacturer,
        model: asset.modelName, code: asset.productCode }).from(asset)
        .leftJoin(location, eq(location.id, equipmentDirectoryLocationId)).all();
      for (const row of equipment) context.set(row.id, [row.name, row.room, row.make, row.model, row.code]);
    }
    if (symbols) {
      for (const [id, symbol] of symbols) {
        if (matchesSearchTerms(words, [symbolTerms(symbol), ...(context.get(id) ?? [])])) {
          reasons.set(id, `House symbol · ${SYMBOL_LABEL[symbol]}`);
        }
      }
    }
    for (const [id, product] of products) {
      // Only a complete serial can locate equipment. Keep the actual value out of result lists.
      if (product.serialNumber && query.toLowerCase() === product.serialNumber.toLowerCase()) {
        reasons.set(id, "Serial number from Home Assistant");
      } else if (matchesSearchTerms(words, [
        product.manufacturer ?? null, product.modelName ?? null, product.modelCode ?? null, ...(context.get(id) ?? []),
      ])) {
        reasons.set(id, product.modelCode ? `Home Assistant model · ${product.modelCode}` : "Product details from Home Assistant");
      }
    }
    const direct = matchesFields(asset.name, asset.manufacturer, asset.modelName, asset.serialNumber, asset.productCode, location.name);
    return db
      .select({
        id: asset.id,
        direct: reasons.size ? sql<number>`case when ${direct} then 1 else 0 end` : sql<number>`1`,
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
      .where(or(direct, reasons.size ? inArray(asset.id, [...reasons.keys()]) : undefined))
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
          row.direct ? null : reasons.get(row.id),
          row.locationName && !row.assignedLocationId
            ? `${row.locationKind === "floor" ? "Map level" : "Mapped room"} · ${row.locationName}` : row.locationName,
          [row.manufacturer || products.get(row.id)?.manufacturer, row.modelName || products.get(row.id)?.modelName].filter(Boolean).join(" "),
        ].filter(Boolean).join(" · "),
        href: `/equipment/${row.id}`,
      }));
  });

  collect("systems", () => {
    const direct = sql<number>`case when ${matchesFields(system.name, system.kind)} then 1 else 0 end`;
    // Match all remaining words on one member. Group before paging so several matching
    // units yield one system and a stable example of why it appeared.
    return db.select({
      id: system.id, name: system.name, kind: system.kind, status: system.status,
      direct, member: min(asset.name),
    }).from(system)
      .leftJoin(systemAsset, eq(systemAsset.systemId, system.id))
      .leftJoin(asset, eq(asset.id, systemAsset.assetId))
      .where(matchesFields(system.name, system.kind, asset.name))
      .groupBy(system.id)
      .orderBy(
        sql`case when ${system.name} = ${query} collate nocase then 0 else 1 end`,
        desc(direct), asc(system.status), asc(system.name), asc(system.id),
      )
      .limit(limit + 1).offset(offset).all()
      .map(row => ({
        id: row.id,
        label: row.name,
        secondary: [
          SYSTEM_KIND_LABEL[row.kind], SYSTEM_STATUS_LABEL[row.status],
          !row.direct && row.member && `Includes ${row.member}`,
        ].filter(Boolean).join(" · "),
        href: `/equipment/systems?system=${encodeURIComponent(row.id)}`,
      }));
  });

  collect("supplies", () => {
    const fields = [part.name, part.manufacturer, part.productCode, part.ean, part.spec, storagePlace.name, location.name];
    // Optional fields contain SQL NULL. Coalesce before negating the ordinary match.
    const ordinary = sql`coalesce(${matchesFields(...fields)}, 0)`;
    const exact = sql`${partLot.label} = ${query} COLLATE NOCASE`;
    // A single lot must account for every term the supply itself does not match.
    // Select its ID before pagination so several matching lots still occupy one result.
    const selectedLot = db.select({ id: partLot.id }).from(partLot)
      .where(and(eq(partLot.partId, part.id), or(exact, and(not(ordinary), matchesFields(...fields, partLot.label)))))
      .orderBy(sql`case when ${exact} then 0 else 1 end`, sql`length(${partLot.label})`, asc(partLot.label), asc(partLot.id))
      .limit(1);
    const lot = alias(partLot, "matched_lot");
    return db
      .select({
        id: part.id,
        name: part.name,
        manufacturer: part.manufacturer,
        productCode: part.productCode,
        spec: part.spec,
        lotId: lot.id,
        lotLabel: lot.label,
        shelf: storagePlace.name,
        room: location.name,
      })
      .from(part)
      .leftJoin(storagePlace, eq(storagePlace.id, part.defaultStoragePlaceId))
      .leftJoin(location, eq(location.id, storagePlace.locationId))
      .leftJoin(lot, eq(lot.id, selectedLot))
      .where(or(ordinary, isNotNull(lot.id)))
      .orderBy(asc(part.name), asc(part.id))
      .limit(limit + 1)
      .offset(offset)
      .all()
      .map((row) => ({
        id: row.id,
        label: row.name,
        secondary: [
          row.lotLabel && `Lot ${row.lotLabel}`,
          [row.manufacturer, row.productCode, row.spec].filter(Boolean).join(" "),
          ...(row.lotId ? [] : [row.shelf, row.room]),
        ].filter(Boolean).join(" · ") || null,
        href: supplyLotHref(row.id, row.lotId),
      }));
  });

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

  // Each occurrence keeps its own target, even if its plan later moves to replacement equipment.
  const workTarget = { equipment: asset.name, system: system.name, place: location.name };
  function workTargetPlace(table: typeof maintenancePlan | typeof maintenanceOccurrence) {
    return eq(location.id, sql`coalesce(${table.locationId}, ${equipmentDirectoryLocationId})`);
  }
  function workMatch(title: typeof maintenancePlan.title | typeof maintenanceOccurrence.title) {
    return matchesFields(title, workTarget.equipment, workTarget.system, workTarget.place);
  }

  collect("tasks", () => {
    const t = maintenanceOccurrence;
    const open = isNull(t.closedAtMs);
    return db.select({
      id: t.id, title: t.title, date: t.dueDate, status: t.status,
      outcome: completion.outcome, voidedAtMs: completion.voidedAtMs, ...workTarget,
    }).from(t)
      .leftJoin(asset, eq(asset.id, t.assetId))
      .leftJoin(system, eq(system.id, t.systemId))
      .leftJoin(location, workTargetPlace(t))
      .leftJoin(completion, eq(completion.id, t.completionId))
      .where(workMatch(t.title))
      .orderBy(
        desc(open), sql`case when ${open} then ${t.dueDate} end asc`,
        desc(t.closedAtMs), desc(t.dueDate), asc(t.title), asc(t.id),
      )
      .limit(limit + 1).offset(offset).all()
      .map(row => {
        const closed = row.status !== "pending" && row.status !== "due";
        const status = row.status === "completed" && row.outcome
          ? recordedOutcome(row.outcome, row.voidedAtMs)
          : { pending: "Open", due: "Open", completed: "Closed", skipped: "Skipped", cancelled: "Cancelled" }[row.status];
        return {
          id: row.id, label: row.title, href: `/tasks/${row.id}`,
          secondary: [status, `${closed ? "Was due" : "Due"} ${formatDate(row.date)}`, row.equipment, row.system, row.place]
            .filter(Boolean).join(" · "),
        };
      });
  });

  collect("plans", () =>
    db.select({ id: maintenancePlan.id, title: maintenancePlan.title, status: maintenancePlan.status, ...workTarget })
      .from(maintenancePlan)
      .leftJoin(asset, eq(asset.id, maintenancePlan.assetId))
      .leftJoin(system, eq(system.id, maintenancePlan.systemId))
      .leftJoin(location, workTargetPlace(maintenancePlan))
      .where(workMatch(maintenancePlan.title))
      .orderBy(asc(maintenancePlan.title), asc(maintenancePlan.id))
      .limit(limit + 1).offset(offset).all()
      .map(row => ({
        id: row.id, label: row.title, href: `/plans/${row.id}`,
        secondary: [row.status === "paused" ? "Paused" : row.status === "cancelled" ? "Cancelled" : null,
          row.equipment, row.system, row.place].filter(Boolean).join(" · ") || null,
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
    const equipmentHits = [...matchingDocumentEquipment(db, query)];
    const filingTerms = sql`CASE a.house_document_type ${sql.join(HOUSE_DOCUMENT_TYPES.map(type =>
      sql`WHEN ${type} THEN ${HOUSE_DOCUMENT_TERMS[type]}`), sql` `)} ELSE '' END`;
    const filedMatch = matchesFields(sql`a.caption`, sql`a.original_filename`, filingTerms);
    const pattern = `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const docs = db.all<{ id: string; label: string; mime: string | null; recordType: string | null; houseType: HouseDocumentType | null; matchPage: number | null }>(sql`
      WITH pageHits AS (${matchingPdfPages(query)})
      SELECT id, label, mime, recordType, houseType, matchPage FROM (
        SELECT a.id, COALESCE(NULLIF(a.caption,''),a.original_filename) AS label, a.mime AS mime, NULL AS recordType, a.house_document_type AS houseType, pageHits.matchPage
        FROM attachment a
        LEFT JOIN pageHits ON pageHits.id=a.id
        WHERE a.caption LIKE ${pattern} ESCAPE '\\' OR a.original_filename LIKE ${pattern} ESCAPE '\\'
          OR pageHits.id IS NOT NULL
          OR (a.house_document_type IS NOT NULL AND ${filedMatch})
          OR EXISTS (
            SELECT 1 FROM attachment_link al
            WHERE al.attachment_id=a.id AND al.entity_kind='asset'
              AND ${inArray(sql`al.entity_id`, equipmentHits)}
          )
        UNION ALL
        SELECT s.id, s.name, NULL, nullif(s.info,''), NULL, NULL
        FROM (${serviceRecordIndex}) s
        WHERE s.name LIKE ${pattern} ESCAPE '\\' OR s.searchText LIKE ${pattern} ESCAPE '\\'
      ) ORDER BY label, id LIMIT ${limit + 1} OFFSET ${offset}
    `);
    return docs.map(row => ({
      id: row.id, label: row.label, href: documentHitHref(row.id, row.matchPage, query),
      secondary: row.mime ? [documentFormat(row.mime),
        row.houseType === "general" ? "House document" : row.houseType ? HOUSE_DOCUMENT_LABELS[row.houseType] : null,
        row.matchPage ? `Page ${row.matchPage}` : null].filter(Boolean).join(" · ") : row.recordType,
    }));
  });

  return groups;
}
