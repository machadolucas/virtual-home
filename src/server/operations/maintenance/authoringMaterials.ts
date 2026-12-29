import "server-only";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { PART_TRACKING_MODES, PART_UNITS, part } from "@/db/schema/inventory";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { id } from "./shared";

export const expectedMaterialUnits = z.array(z.object({
  partId: id, unit: z.enum(PART_UNITS), isKit: z.boolean().optional(),
  trackingMode: z.enum(PART_TRACKING_MODES).optional(), archived: z.boolean().optional(),
})).max(50).optional();

interface Material {
  partId: string;
  qtyMilli: number;
  isRequired: boolean;
  notes?: string | null;
}

function sameLine(saved: Material | undefined, line: Material) {
  return saved !== undefined && saved.qtyMilli === line.qtyMilli && saved.isRequired === line.isRequired &&
    (saved.notes ?? null) === (line.notes ?? null);
}

/** Match by stable part ID, independently of label sorting or catalog renames. */
export function sameMaterials(saved: readonly Material[], lines: readonly Material[]) {
  if (saved.length !== lines.length) return false;
  const byId = new Map(saved.map(line => [line.partId, line]));
  return new Set(lines.map(line => line.partId)).size === lines.length &&
    lines.every(line => sameLine(byId.get(line.partId), line));
}

/** Check the catalog under the same write lock as the parent edit. Keep a legacy
 * amount readable but never create a new line that completion cannot consume. */
export function prepareMaterials(
  tx: Db, proposed: readonly Material[], saved: readonly Material[],
  expectedUnits: z.infer<typeof expectedMaterialUnits>,
) {
  if (!proposed.length) return [];
  const requested = new Set(proposed.map(line => line.partId));
  if (requested.size !== proposed.length) {
    throw new ValidationError("duplicate_material", "List each supply once and edit its amount.");
  }
  const parts = tx.select({
    id: part.id, name: part.name, unit: part.unit, isKit: part.isKit,
    trackingMode: part.trackingMode, archivedAtMs: part.archivedAtMs,
  }).from(part).where(inArray(part.id, [...requested])).all();
  const byId = new Map(parts.map(item => [item.id, item]));
  const prior = new Map(saved.map(line => [line.partId, line]));
  const expected = new Map(expectedUnits?.map(line => [line.partId, line]));
  if (expected.size !== (expectedUnits?.length ?? 0)) {
    throw new ValidationError("duplicate_material", "Review each supply once.");
  }
  return proposed.map(line => {
    const item = byId.get(line.partId);
    const previous = prior.get(line.partId);
    // Older editors never sent material notes. Explicit null still clears a note.
    const notes = line.notes === undefined ? previous?.notes ?? null : line.notes;
    const unchanged = sameLine(previous, { ...line, notes });
    const guard = expected.get(line.partId);
    if (!item && !guard) throw new NotFoundError("part", line.partId);
    const archived = item?.archivedAtMs !== null;
    if (!item || (archived && !unchanged) || (guard && (
      (guard.archived ?? false) !== archived || item.unit !== guard.unit ||
      (guard.isKit !== undefined && item.isKit !== guard.isKit) ||
      (guard.trackingMode !== undefined && item.trackingMode !== guard.trackingMode)
    ))) {
      throw new ConflictError("plan_material_unit_changed", "Check the supply before using its quantity.", {
        partId: line.partId, name: item?.name, currentUnit: archived ? null : item?.unit,
        isKit: item?.isKit, trackingMode: item?.trackingMode,
      });
    }
    if (!unchanged && item.trackingMode === "discrete" && line.qtyMilli % 1000 !== 0) {
      throw new ValidationError("qty_not_whole_unit", "Enter a whole number for this supply.", {
        partId: item.id, name: item.name,
      });
    }
    return { ...line, notes };
  });
}
