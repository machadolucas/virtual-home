"use server";

import { revalidatePath } from "next/cache";
import { and, eq, ne, sql } from "drizzle-orm";
import { getDb, writeTx, type Db } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { location, locationMapping } from "@/db/schema";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { writeAudit } from "@/domain/inventory";
import { action } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { adoptionRooms } from "@/server/queries/ha/adoptionRooms";
import { areaMatchReview, currentMappingReview, mappingIdentity } from "@/server/queries/ha/mappings";
import { suggestLocationMappings } from "@/server/ha/registryCache";
import { userContext } from "@/server/queries/settings/household";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import { decideMappingInput } from "./schemas";
import { z } from "zod";

/**
 * Deciding HA area/floor -> app location mappings.
 *
 * §7.3's rule: a suggestion is never auto-confirmed. A confirmed mapping defaults the location of
 * every piece of equipment imported from that area and groups the 3D view, so it is a claim about
 * the house that a person makes. `rejected` is a real, sticky decision too — it stops the
 * suggester re-proposing the same pairing on every sync.
 */

export const decideLocationMapping = action(decideMappingInput, async (input, session) => {
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const { review } = input;
      if (review && review.accountId !== session.user.id) throw new HttpError(403, "account_changed");
      const ctx = userContext(session, tx);
      const existing = tx
        .select()
        .from(locationMapping)
        .where(
          and(eq(locationMapping.haKind, input.haKind), eq(locationMapping.haId, input.haId)),
        )
        .get();

      if (review) {
        const current = currentMappingReview(tx, input, existing, input.locationId ?? null);
        if (!current || current.sourceKey !== review.sourceKey) throw new ConflictError("mapping_changed");
        if (input.decision !== "clear") {
          if (!current.selected || current.selected.reviewKey !== review.locationKey) {
            throw new ConflictError("mapping_location_changed");
          }
          const desired = input.decision === "confirm" ? "confirmed" : "rejected";
          // A lost response can be confirmed without changing the last decision or its author.
          if (existing?.source === desired && existing.locationId === current.selected.value) return;
          if (input.decision === "confirm") {
            const kind = current.selected.kind;
            if (input.haKind === "floor" ? kind !== "floor" : kind !== "room" && kind !== "zone") {
              throw new ValidationError("mapping_location_kind", "Choose a floor for a floor or a room or zone for an area.");
            }
            if (input.haKind === "area" && tx.select({ id: locationMapping.id }).from(locationMapping)
              .where(and(eq(locationMapping.haKind, "area"), eq(locationMapping.source, "confirmed"),
                eq(locationMapping.locationId, current.selected.value), ne(locationMapping.haId, input.haId))).get()) {
              throw new ConflictError("mapping_location_taken");
            }
          }
        } else if (!existing) return;
        if (current.decisionKey !== review.decisionKey) throw new ConflictError("mapping_changed");
      }

      const at = Math.max(nowMs(), (existing?.updatedAtMs ?? 0) + 1);
      if (input.decision === "clear") {
        if (!existing) return;
        tx.delete(locationMapping).where(eq(locationMapping.id, existing.id)).run();
        writeAudit(tx, ctx, {
          entityTable: "location_mapping",
          entityId: mappingIdentity(input),
          action: "deleted",
          summary: `mapping for ${input.haKind} ${input.haId} cleared`,
        });
        return;
      }

      if (input.decision === "reject") {
        // A rejection still needs a `location_id` (the column is NOT NULL). Keeping the rejected
        // pairing is the point: it is what the suggester checks before proposing again.
        const locationId = input.locationId ?? existing?.locationId ?? null;
        if (locationId === null) {
          throw new ValidationError(
            "reject_needs_target",
            "rejecting records which pairing was rejected, so it needs the location that was proposed",
          );
        }
        upsert(tx, existing?.id ?? null, {
          haKind: input.haKind,
          haId: input.haId,
          locationId,
          source: "rejected",
          at,
          actorUserId: ctx.actorUserId,
        });
        writeAudit(tx, ctx, {
          entityTable: "location_mapping",
          entityId: existing?.id ?? input.haId,
          action: "updated",
          summary: `mapping ${input.haKind} ${input.haId} rejected`,
        });
        return;
      }

      // confirm
      if (input.locationId == null) {
        throw new ValidationError("confirm_needs_location", "choose a location to confirm");
      }
      const target = tx.select().from(location).where(eq(location.id, input.locationId)).get();
      if (!target) throw new NotFoundError("location", input.locationId);
      if (input.haKind === "area" && target.kind === "floor") {
        throw new ValidationError(
          "area_mapped_to_floor",
          "an HA area is a room-sized thing — map it to a room or a zone, and map the HA floor to the floor",
        );
      }
      confirmMapping(tx, ctx, input, existing?.id ?? null, target, at);
    }),
  );
  revalidateMappings();
  return { ok: true as const };
});

const reviewKey = z.string().regex(/^[a-f0-9]{64}$/);
const areaRoomsInput = z.strictObject({
  accountId: z.string().min(1).max(240),
  matches: z.array(z.strictObject({
    haId: z.string().min(1), sourceKey: reviewKey, decisionKey: reviewKey,
    locationId: z.string().min(1), locationKey: reviewKey,
  })).min(1).max(50).refine(rows =>
    new Set(rows.map(row => row.haId)).size === rows.length &&
    new Set(rows.map(row => row.locationId)).size === rows.length),
});

/** Match only undecided areas, independently of any device import. Check the whole
 * selection against current options before writing even the first confirmation. */
export const confirmAreaRooms = action(areaRoomsInput, async (input, session) => {
  if (input.accountId !== session.user.id) throw new HttpError(403, "account_changed");
  mapDomainErrors(() => writeTx(getDb().db, tx => {
    const ctx = userContext(session, tx);
    const { areas, occupied } = areaMatchReview(tx);
    const byId = new Map(areas.map(area => [area.haId, area]));
    const rooms = new Map(adoptionRooms(tx).map(room => [room.value, room]));
    const changes = input.matches.flatMap(match => {
      const area = byId.get(match.haId);
      if (!area || area.sourceKey !== match.sourceKey) throw new ConflictError("mapping_changed");
      const room = rooms.get(match.locationId);
      if (!room || room.reviewKey !== match.locationKey) throw new ConflictError("mapping_location_changed");
      // The response may have been lost. Keep the original confirmation, author and audit.
      if (area.existing?.source === "confirmed") {
        if (area.existing.locationId === room.value) return [];
        throw new ConflictError("mapping_changed");
      }
      if (area.decisionKey !== match.decisionKey) throw new ConflictError("mapping_changed");
      if (occupied.has(room.value)) throw new ConflictError("mapping_location_taken");
      return [{ area, room }];
    });
    for (const { area, room } of changes) {
      confirmMapping(tx, ctx, { haKind: "area", haId: area.haId }, area.existing?.id ?? null,
        { id: room.value, name: room.label }, Math.max(nowMs(), (area.existing?.updatedAtMs ?? 0) + 1));
    }
  }));
  revalidateMappings();
  return { ok: true as const, count: input.matches.length };
});

function confirmMapping(tx: Db, ctx: ReturnType<typeof userContext>, input: { haKind: "area" | "floor"; haId: string },
  existingId: string | null, target: { id: string; name: string }, at: number) {
  upsert(tx, existingId, {
    haKind: input.haKind, haId: input.haId, locationId: target.id, source: "confirmed", at,
    actorUserId: ctx.actorUserId,
  });
  writeAudit(tx, ctx, {
    entityTable: "location_mapping",
    entityId: existingId ?? input.haId,
    action: "updated",
    summary: `${input.haKind} ${input.haId} confirmed as ${target.name}`,
  });
}

function revalidateMappings() {
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant");
  revalidatePath("/equipment");
}

function upsert(
  tx: Db,
  id: string | null,
  values: {
    haKind: "area" | "floor";
    haId: string;
    locationId: string;
    source: "confirmed" | "rejected";
    at: number;
    actorUserId: string | null;
  },
): void {
  const row = {
    haKind: values.haKind,
    haId: values.haId,
    locationId: values.locationId,
    source: values.source,
    // Confidence only means something for a suggestion; a decision replaces it.
    confidence: null,
    matchReason: "manual",
    decidedBy: values.actorUserId,
    decidedAtMs: values.at,
    updatedAtMs: values.at,
    updatedBy: values.actorUserId,
  };
  if (id === null) {
    tx.insert(locationMapping)
      .values({ id: newId(), ...row, createdAtMs: values.at, createdBy: values.actorUserId })
      .run();
  } else {
    tx.update(locationMapping).set(row).where(eq(locationMapping.id, id)).run();
  }
}

/**
 * Re-run the name matcher over the cached registry.
 *
 * `suggestLocationMappings` only ever writes `source='suggested'` rows for pairings that have no
 * row at all, so this is safe to press repeatedly: it cannot overwrite a confirmation and cannot
 * resurrect a rejection.
 *
 * Two things it now avoids. It does not open a second write transaction to record that nothing
 * happened — an audit row per fruitless press is noise in the one log that is supposed to be a
 * record of decisions. And it returns `locationCount`, because "no new exact name matches were
 * found" is the wrong sentence when the household has no rooms to match *against*: the matcher
 * returns early in that case and never compares a single name.
 */
export const refreshMappingSuggestions = action(z.object({}).optional(), async (_input, session) => {
  const handle = getDb();
  const locationCount =
    handle.db.select({ n: sql<number>`count(*)` }).from(location).get()?.n ?? 0;
  const suggestions = suggestLocationMappings(handle, nowMs());
  if (suggestions.length > 0) {
    writeTx(handle.db, (tx) => {
      const ctx = userContext(session, tx);
      writeAudit(tx, ctx, {
        entityTable: "location_mapping",
        entityId: "suggestions",
        action: "updated",
        summary: `${suggestions.length} new mapping suggestion(s) from exact name matches`,
      });
    });
  }
  revalidatePath("/home-assistant");
  revalidatePath("/settings/home-assistant");
  return { added: suggestions.length, locationCount };
});
