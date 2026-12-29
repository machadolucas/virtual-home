"use server";

import { and, asc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { readTx } from "@/db/client";
import { part } from "@/db/schema/inventory";
import { maintenanceOccurrence } from "@/db/schema/maintenance";
import { completionStock, expectedMaterialsFor } from "@/domain/inventory";
import { COMPLETION_MATERIAL_LIMIT } from "@/domain/materialLimits";
import type { CompletionSupply } from "@/features/maintenance/materials";
import { searchTerms } from "@/features/search/terms";
import { action } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { maintenanceContext } from "@/server/queries/maintenance/context";
import { readEquipmentSupplies } from "@/server/queries/maintenance/equipmentSupplies";
import { id } from "./shared";

const PAGE_SIZE = 20;

/** Only read the catalog when a member explicitly adds a supply to an open task. */
export const listCompletionSupplies = action(
  z.object({
    occurrenceId: id, expectedAccountId: id, query: z.string().trim().max(200),
    added: z.array(id).max(COMPLETION_MATERIAL_LIMIT).optional(),
    page: z.number().int().min(0).max(100_000).optional(),
  }),
  ({ occurrenceId, expectedAccountId, query, added = [], page = 0 }, session) => {
    if (expectedAccountId !== session.user.id) throw new HttpError(403, "completion_account_changed");
    const { db, today } = maintenanceContext(session.user.id);
    return readTx(db, tx => {
      const task = tx.select().from(maintenanceOccurrence).where(eq(maintenanceOccurrence.id, occurrenceId)).get();
      if (!task) throw new HttpError(404, "not_found");
      if (task.status !== "due" && task.status !== "pending") throw new HttpError(409, "occurrence_not_open");
      // Exclude the open draft before paging so previously added extras cannot
      // fill a whole page and hide the remaining choices.
      const excluded = [...new Set([...expectedMaterialsFor(tx, task).map(line => line.partId), ...added])];
      const saved = new Map<string, number | null>();
      for (const line of task.assetId ? readEquipmentSupplies(tx, task.assetId) : []) {
        // The same supply can serve two roles with different amounts. Don't guess which one was used.
        const existing = saved.get(line.partId);
        saved.set(line.partId, existing === undefined || existing === line.qtyMilli ? line.qtyMilli : null);
      }

      const text = sql`vh_search_text(concat_ws(' ', ${part.name}, ${part.spec}, ${part.manufacturer},
        ${part.productCode}, ${part.ean}, ${part.dimensions}))`;
      const rows = tx.select({
        id: part.id, name: part.name, spec: part.spec, unit: part.unit, trackingMode: part.trackingMode,
        tracksLots: part.tracksLots, isKit: part.isKit, productCode: part.productCode, manufacturer: part.manufacturer,
      }).from(part)
        .where(and(isNull(part.archivedAtMs), eq(part.stockMode, "stocked"),
          excluded.length ? notInArray(part.id, excluded) : undefined,
          ...searchTerms(query).map(term => sql`instr(${text}, ${term}) > 0`)))
        .orderBy(sql`case when ${inArray(part.id, [...saved.keys()])} then 0 else 1 end`, asc(part.name), asc(part.id))
        .limit(PAGE_SIZE + 1).offset(page * PAGE_SIZE).all();

      const choices = rows.slice(0, PAGE_SIZE).map((row): CompletionSupply => {
        const suggestedQtyMilli = saved.get(row.id) ?? null;
        const stock = completionStock(tx, row, suggestedQtyMilli ?? (row.trackingMode === "discrete" ? 1000 : 0), today);
        return {
          partId: row.id, partName: row.name, unit: row.unit, trackingMode: row.trackingMode,
          spec: [row.isKit ? "Whole kit" : null, row.manufacturer, row.productCode, row.spec].filter(Boolean).join(" · ") || null,
          suggestedQtyMilli, availableMilli: stock.availableMilli, lotLabel: stock.lotLabel,
        };
      });
      return { choices, more: rows.length > PAGE_SIZE };
    });
  },
);
