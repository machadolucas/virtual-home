import "server-only";
/**
 * `GET /api/search?q=…` — the header search's index.
 *
 * The small household directories share accent-insensitive matching with their pickers.
 * Larger collections such as work history and document text are filtered in SQLite.
 * Each group is capped and each result carries the href that opens the thing.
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
import { matchesSearchTerms, normaliseSearchText, searchTerms } from "@/features/search/terms";
import { kindOfMedium, MEDIUM_LABELS, systemOfMedium } from "@/features/projects/infraMedium";
import { duplicateReferences } from "@/features/projects/routeReferences";
import { ROUTE_KIND_LABEL, ROUTE_SYSTEM_LABEL } from "@/house/model/propertyTree";
import { houseRouteHref } from "@/house/store/urlSync";
import { listSystemRoutes } from "./assets/systemRoutes";
import { and, asc, desc, eq, isNull, like, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { findSectionDestination } from "@/ui/shell/sectionDestinations";
import type { Db } from "@/db/client";
import { supplyLotHref, supplyMatcher } from "@/features/inventory/filter";
import { supplyEquipment } from "./inventory/usage";
import { documentHitHref } from "@/features/documents/libraryCategory";
import { documentFormat, matchingFileMetadata, matchingPdfPages, serviceRecordIndex } from "./documents";
import { equipmentAtLocationHref, locationRecordHref, mappedHouseLocations } from "./houseLocations";
import { equipmentDirectoryLocationId, equipmentHouseDestinations, equipmentHouseIndex } from "./equipmentHouse";
import { PLACEMENT_SYMBOLS, SYMBOL_LABEL } from "@/house/model/placementSymbols";
import { symbolTerms } from "@/features/assets/houseSymbols";
import { loadMembers } from "@/server/queries/maintenance/context";
import { householdTimezone } from "@/server/queries/settings/household";
import { recordedOutcome, recordedWhen, recordedWho } from "@/features/maintenance/recordedWork";
import { formatDate } from "@/features/maintenance/dueDate";
import { system, systemAsset } from "@/db/schema/assets";
import { equipmentSearchNames } from "./assets/searchNames";
import { equipmentMatchReason } from "@/features/assets/searchNames";
import { ASSET_STATUS_LABEL, SYSTEM_KIND_LABEL, SYSTEM_STATUS_LABEL } from "@/features/assets/labels";
import { HOUSE_DOCUMENT_LABELS, type HouseDocumentType } from "@/domain/houseDocuments";
import { asset, location, maintenancePlan, maintenanceOccurrence, completion, part, partLot, procedure, project, serviceProvider, storagePlace } from "@/db/schema";

/** Per-group cap. Eight is what the header surface can show without becoming a page of its own. */
const PER_GROUP = 8;
const MIN_QUERY = 2;
const symbolIndex = PLACEMENT_SYMBOLS.map(symbol => symbolTerms(symbol).toLowerCase());

export const SEARCH_GROUP_LABELS = {
  sections: "Go to section",
  equipment: "Equipment",
  systems: "Systems",
  routes: "Routes",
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
  /** A second destination shares one result and never counts toward the page limit. */
  alternate?: { text: "Equipment" | "Locate" | "Room"; href: string; label: string };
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
  const words = searchTerms(query);
  const exactName = words.join(" ");
  function nameRank(label: string) {
    const name = normaliseSearchText(label).replace(/\s+/gu, " ");
    return name === exactName ? 0 : words.every(word => name.includes(word)) ? 1 : 2;
  }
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

  collect("equipment", () => {
    if (!words.length) return [];
    const names = equipmentSearchNames(db, words.length === 1 && query.includes("."));
    const products = reportedProducts(db);
    // Only scan all placements if a typed word could match a saved symbol.
    const house = words.some(word => symbolIndex.some(label => label.includes(word)))
      ? equipmentHouseIndex(db) : null;
    // Keep saved serial searches on their original literal SQLite terms. Never fold a serial
    // into the searchable name, room or product, or put it in a result.
    const literal = matchesFields(asset.name, asset.manufacturer, asset.modelName, asset.serialNumber, asset.productCode, location.name);
    const parent = alias(location, "equipment_parent");
    const rows = db
      .select({
        id: asset.id,
        literalMatch: sql<number>`case when ${asset.serialNumber} is not null and ${literal} then 1 else 0 end`,
        name: asset.name,
        manufacturer: asset.manufacturer,
        modelName: asset.modelName,
        productCode: asset.productCode,
        assignedLocationId: asset.locationId,
        locationName: location.name,
        locationKind: location.kind,
        floor: parent.name,
        status: asset.status,
        replacedByAssetId: asset.replacedByAssetId,
      })
      .from(asset)
      .leftJoin(location, eq(location.id, equipmentDirectoryLocationId))
      .leftJoin(parent, and(eq(parent.id, location.parentId), eq(parent.kind, "floor")))
      .orderBy(
        asc(asset.name),
        // Prefer the unit in service when a replacement inherits the old name.
        sql`case when ${asset.replacedByAssetId} is null and ${asset.status} = 'installed' then 0 else 1 end`,
        asc(asset.id),
      )
      .all();
    // Two rows with the same name can already be distinct by model, room or status.
    // Compare the stable details before filtering so a copied reference keeps working.
    function describe(row: typeof rows[number], reason?: string | null, reference?: string | null) {
      return [
        row.replacedByAssetId ? "Replaced" : ASSET_STATUS_LABEL[row.status],
        reason,
        row.locationName && !row.assignedLocationId
          ? `${row.locationKind === "floor" ? "Map level" : "Mapped room"} · ${row.locationName}` : row.locationName,
        row.floor,
        [row.manufacturer || products.get(row.id)?.manufacturer, row.modelName || products.get(row.id)?.modelName].filter(Boolean).join(" "),
        reference,
      ].filter(Boolean).join(" · ");
    }
    const byName = Map.groupBy(rows, row => row.name);
    const duplicates = rows.filter(row => byName.get(row.name)!.length > 1);
    const references = duplicateReferences(duplicates, row => JSON.stringify([row.name, describe(row)]));
    const matches = rows.flatMap(row => {
      const reference = references.get(row.id) ?? null;
      const saved = [row.name, row.locationName, row.floor, row.manufacturer, row.modelName, row.productCode, reference];
      let reason: string | null = null;
      let connections = false;
      if (!row.literalMatch && !matchesSearchTerms(words, saved)) {
        const symbol = house?.symbols.get(row.id);
        const product = products.get(row.id);
        const match = equipmentMatchReason(names.get(row.id), words);
        reason = match?.label ?? null;
        connections = match?.connections ?? false;
        if (!reason && symbol && matchesSearchTerms(words, [...saved, symbolTerms(symbol)])) {
          reason = `House symbol · ${SYMBOL_LABEL[symbol]}`;
        }
        if (!reason && product) {
          const details = [...saved, product.manufacturer ?? null, product.modelName ?? null];
          if (product.serialNumber?.toLowerCase() === query.toLowerCase()) {
            reason = "Serial number from Home Assistant";
          } else if (matchesSearchTerms(words, details)) {
            reason = "Product details from Home Assistant";
          } else if (product.modelCode && matchesSearchTerms(words, [...details, product.modelCode])) {
            reason = `Home Assistant model · ${product.modelCode}`;
          }
        }
        if (!reason) return [];
      }
      return [{ row, reason, connections, reference, rank: nameRank(row.name) }];
    });
    const page = matches.sort((a, b) => a.rank - b.rank).slice(offset, offset + limit + 1);
    const ids = page.slice(0, limit).map(({ row }) => row.id);
    const destinations = house ? house.destinationsFor(ids) : equipmentHouseDestinations(db, ids);
    return page.map(({ row, reason, connections, reference }) => {
      const secondary = describe(row, reason, reference);
      const hit: SearchHit = {
        id: row.id, label: row.name, secondary,
        href: connections ? `/equipment/${row.id}?tab=connections` : `/equipment/${row.id}`,
      };
      const destination = destinations.get(row.id);
      if (destination) {
        const marker = destination.selection.kind === "equipment";
        const action = marker ? `Locate ${row.name} in House` : `Show room in House for ${row.name}`;
        hit.alternate = {
          text: marker ? "Locate" : "Room",
          href: destination.href,
          label: `${action} · ${secondary}`,
        };
      }
      return hit;
    });
  });

  collect("systems", () => {
    if (!words.length) return [];
    // Match all remaining words on one member. Group before paging so several matching
    // units yield one system and a stable example of why it appeared.
    const rows = db.select({
      id: system.id, name: system.name, kind: system.kind, status: system.status,
      member: asset.name,
    }).from(system)
      .leftJoin(systemAsset, eq(systemAsset.systemId, system.id))
      .leftJoin(asset, eq(asset.id, systemAsset.assetId))
      .orderBy(asc(system.status), asc(system.name), asc(system.id), asc(asset.name)).all();
    const matches = [];
    for (const units of Map.groupBy(rows, row => row.id).values()) {
      const row = units[0]!;
      const fields = [row.name, SYSTEM_KIND_LABEL[row.kind], row.kind];
      const direct = matchesSearchTerms(words, fields);
      const member = direct ? null : units.find(unit => unit.member && matchesSearchTerms(words, [...fields, unit.member]))?.member;
      if (!direct && !member) continue;
      matches.push({ row, member, rank: direct ? nameRank(row.name) : 3 });
    }
    return matches.sort((a, b) => a.rank - b.rank).slice(offset, offset + limit + 1)
      .map(({ row, member }) => ({
        id: row.id,
        label: row.name,
        secondary: [
          SYSTEM_KIND_LABEL[row.kind], SYSTEM_STATUS_LABEL[row.status],
          member && `Includes ${member}`,
        ].filter(Boolean).join(" · "),
        href: `/equipment/systems?system=${encodeURIComponent(row.id)}`,
      }));
  });

  collect("routes", () => {
    const words = searchTerms(query);
    if (!words.length) return [];
    const fullName = words.join(" ");
    // The Systems catalogue verifies the current model, points and endpoints in batches.
    // Historical links remain in that catalogue but cannot be opened in House.
    const routes = listSystemRoutes(db).filter(route => route.available && route.lifecycle !== "removed" && route.id.length <= 64);
    // Systems supplies the reference. Accent folding can also expose lookalikes in search.
    const references = duplicateReferences(routes, route =>
      JSON.stringify([normaliseSearchText(route.name).replace(/\s+/gu, " "), route.medium]));
    const matches = routes.flatMap(route => {
      const reference = route.reference ?? references.get(route.id) ?? null;
      const medium = MEDIUM_LABELS[route.medium];
      const stage = route.lifecycle === "planned" ? "Planned" : "Installed";
      const places = route.places.filter(place => place !== "Location not recorded");
      const fields = [route.name, medium, stage, route.nominalSize, reference, ROUTE_SYSTEM_LABEL[systemOfMedium(route.medium)],
        ROUTE_KIND_LABEL[kindOfMedium(route.medium)]];
      if (!matchesSearchTerms(words, [...fields, ...places, ...route.endpoints])) return [];
      const houseHref = houseRouteHref(route.id);
      if (!houseHref) return [];

      const name = normaliseSearchText(route.name).replace(/\s+/gu, " ");
      const rank = name === fullName ? 0 : words.every(word => name.includes(word)) ? 1 : 2;
      // Prefer a matching waypoint to a long list of rooms, including for cross-floor runs.
      const contextWords = words.filter(word => !name.includes(word));
      let waypoint = "";
      let score = 0;
      for (const place of places) {
        if (score === contextWords.length) break;
        const text = normaliseSearchText(place);
        const weight = contextWords.filter(word => text.includes(word)).length;
        if (weight > score) { waypoint = place; score = weight; }
      }
      const path = waypoint || [...new Set([places[0], places.at(-1)])].filter(Boolean).join(" → ");
      const endpoint = route.endpoints.find(label => {
        const text = normaliseSearchText(label);
        return contextWords.some(word => text.includes(word));
      });
      const secondary = [medium, route.nominalSize, stage, endpoint, path, reference].filter(Boolean).join(" · ");
      return [{ id: route.id, label: route.name, secondary, houseHref, rank }];
    });
    // Preserve the catalogue's name and ID order within each rank.
    return matches.sort((a, b) => a.rank - b.rank).slice(offset, offset + limit + 1)
      .map(({ id, label, secondary, houseHref }) => ({
        id, label, secondary, href: `/equipment/systems?route=${encodeURIComponent(id)}`,
        alternate: { text: "Locate" as const, href: houseHref, label: `Locate ${label} in House · ${secondary}` },
      }));
  });

  collect("supplies", () => {
    if (!words.length) return [];
    // Include archived records and old lots. Do not compute stock or demand for search.
    const parts = db.select({
      id: part.id, name: part.name, manufacturer: part.manufacturer, productCode: part.productCode,
      spec: part.spec, ean: part.ean, archived: part.archivedAtMs,
      shelf: storagePlace.name, room: location.name,
    }).from(part)
      .leftJoin(storagePlace, eq(storagePlace.id, part.defaultStoragePlaceId))
      .leftJoin(location, eq(location.id, storagePlace.locationId))
      .orderBy(asc(part.name), asc(part.id)).all();
    if (!parts.length) return [];
    const lots = db.select({ id: partLot.id, label: partLot.label, partId: partLot.partId })
      .from(partLot).orderBy(asc(partLot.partId), asc(partLot.label)).all();
    const byPart = Map.groupBy(lots, lot => lot.partId);
    const equipment = supplyEquipment(db);
    const match = supplyMatcher(query);
    const direct: SearchHit[] = [];
    const related: SearchHit[] = [];
    for (const row of parts) {
      if (direct.length > offset + limit) break;
      const result = match(
        [row.name, row.manufacturer, row.productCode, row.ean, row.spec, row.shelf, row.room],
        byPart.get(row.id) ?? [], equipment.get(row.id)?.clues ?? [],
      );
      if (!result) continue;
      const { lot, reason } = result;
      const hits = reason ? related : direct;
      if (hits.length > offset + limit) continue;
      hits.push({
        id: row.id,
        label: row.name,
        secondary: [
          row.archived !== null && "Archived",
          lot && `Lot ${lot.label}`,
          reason,
          [row.manufacturer, row.productCode, row.spec].filter(Boolean).join(" "),
          ...(lot ? [] : [row.shelf, row.room]),
        ].filter(Boolean).join(" · ") || null,
        href: supplyLotHref(row.id, lot?.id ?? null),
      });
    }
    return [...direct, ...related].slice(offset, offset + limit + 1);
  });

  collect("rooms", () => {
    if (!words.length) return [];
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
      .orderBy(asc(location.name), asc(location.id))
      .all()
      .flatMap(row => matchesSearchTerms(words, [row.name, row.parentName])
        ? [{ ...row, rank: nameRank(row.name) }] : [])
      .sort((a, b) => a.rank - b.rank)
      .slice(offset, offset + limit + 1);
    const mapped = mappedHouseLocations(db, rows.map(row => row.id));
    return rows.map(row => {
      const onMap = mapped.has(row.id);
      const destination = onMap ? "Show in House" : row.kind !== "property" ? "Equipment list" : null;
      return {
        id: row.id,
        label: row.name,
        secondary: [row.parentName, destination].filter(Boolean).join(" · ") || null,
        href: locationRecordHref(row, mapped),
        ...(onMap && { alternate: {
          text: "Equipment" as const,
          href: equipmentAtLocationHref(row.id),
          label: `Equipment in ${[row.name, row.parentName].filter(Boolean).join(" · ")}`,
        } }),
      };
    });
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
    // History uses the unit serviced, including on replacement. The schedule can
    // move to a new unit later. System and place targets belong to the occurrence.
    const receiptPlace = sql`case
      when ${completion.assetId} is not null then ${equipmentDirectoryLocationId}
      when ${maintenanceOccurrence.systemId} is null then ${maintenanceOccurrence.locationId}
    end`;
    const completedWork = db.select({
      id: completion.id, title: maintenanceOccurrence.title,
      date: completion.completedLocalDate, atMs: completion.completedAtMs, precision: completion.completedAtPrecision,
      outcome: completion.outcome, voidedAtMs: completion.voidedAtMs,
      performerId: completion.performedByUserId, providerName: serviceProvider.name, recorderId: completion.recordedBy,
      ...workTarget,
    }).from(completion)
      .innerJoin(maintenanceOccurrence, eq(maintenanceOccurrence.id, completion.occurrenceId))
      .leftJoin(asset, eq(asset.id, completion.assetId))
      .leftJoin(system, and(isNull(completion.assetId), eq(system.id, maintenanceOccurrence.systemId)))
      .leftJoin(location, eq(location.id, receiptPlace))
      .leftJoin(serviceProvider, eq(serviceProvider.id, completion.performedByProviderId))
      .where(matchesFields(maintenanceOccurrence.title, completion.notes, serviceProvider.name,
        workTarget.equipment, workTarget.system, workTarget.place))
      .orderBy(desc(completion.completedAtMs), asc(completion.id)).limit(limit + 1).offset(offset).all();
    if (!completedWork.length) return [];
    const tz = householdTimezone(db);
    const members = loadMembers(db, { includeInactive: true });
    return completedWork.map((row) => ({
      id: row.id, label: row.title, href: `/history/completions/${row.id}`,
      secondary: [
        recordedOutcome(row.outcome, row.voidedAtMs), recordedWhen(row.precision, row.date, row.atMs, tz),
        recordedWho(members, row.performerId, row.providerName, row.recorderId),
        row.equipment, row.system, row.place,
      ].filter(Boolean).join(" · "),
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
    const docs = db.all<{ id: string; label: string; mime: string | null; recordType: string | null;
      houseType: HouseDocumentType | null; matchPage: number | null; equipment: string | null }>(sql`
      WITH pageHits AS (${matchingPdfPages(query)}), metadata AS (${matchingFileMetadata(db, query)})
      SELECT id, label, mime, recordType, houseType, matchPage, equipment FROM (
        SELECT a.id, COALESCE(NULLIF(a.caption,''),a.original_filename) AS label, a.mime AS mime, NULL AS recordType,
          a.house_document_type AS houseType, pageHits.matchPage, metadata.equipment
        FROM attachment a
        LEFT JOIN pageHits ON pageHits.id=a.id
        LEFT JOIN metadata ON metadata.id=a.id
        WHERE pageHits.id IS NOT NULL OR metadata.id IS NOT NULL
        UNION ALL
        SELECT s.id, s.name, NULL, nullif(s.info,''), NULL, NULL, NULL
        FROM (${serviceRecordIndex}) s
        WHERE s.name LIKE ${pattern} ESCAPE '\\' OR s.searchText LIKE ${pattern} ESCAPE '\\'
      ) ORDER BY label, id LIMIT ${limit + 1} OFFSET ${offset}
    `);
    return docs.map(row => ({
      id: row.id, label: row.label, href: documentHitHref(row.id, row.matchPage, query),
      secondary: row.mime ? [documentFormat(row.mime),
        row.houseType === "general" ? "House document" : row.houseType ? HOUSE_DOCUMENT_LABELS[row.houseType] : null,
        row.matchPage ? `Page ${row.matchPage}` : row.equipment].filter(Boolean).join(" · ") : row.recordType,
    }));
  });

  return groups;
}
