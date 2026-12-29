"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { getDb, writeTx, type Db } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { idempotencyKey, SYSTEM_SAVE_RECEIPT_PREFIX } from "@/db/schema/system";
import { asset, infraRoute, location, maintenanceOccurrence, maintenancePlan, projectLink, system, systemAsset, systemLocation } from "@/db/schema";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { writeAudit } from "@/domain/inventory";
import { houseSymbolGroups, matchesSymbol } from "@/features/assets/houseSymbols";
import { SYSTEM_MEMBER_LIMIT } from "@/features/assets/systemLimits";
import { systemNameKey } from "@/features/assets/systemName";
import { action, freshAction } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { houseGroupCandidates } from "@/server/queries/assets/houseGroups";
import { systemEquipmentOptions } from "@/server/queries/assets/systems";
import { equipmentHouseSymbols } from "@/server/queries/equipmentHouse";
import { verifiedImportAssetIds } from "@/server/queries/ha/importSystemReview";
import { userContext } from "@/server/queries/settings/household";
import { mapDomainErrors } from "@/server/actions/inventory/errors";
import { addSystemMembersInput, deleteSystemInput, upsertSystemInput, type UpsertSystemInput } from "./schemas";

function memberRoles(tx: Db, systemId: string): Map<string, string | null> {
  const rows = tx.select().from(systemAsset).where(eq(systemAsset.systemId, systemId)).all();
  return new Map(rows.map((row) => [row.assetId, row.role]));
}

/** Child links can change without a new timestamp on the parent. Check both sets
 * under the write lock, even if the updated counts happen to match. */
function requireReviewedSystem(
  tx: Db, id: string, updatedAtMs: number | undefined, roles: ReadonlyMap<string, string | null>,
  expected: NonNullable<UpsertSystemInput["expected"]>,
) {
  if (expected.updatedAtMs !== updatedAtMs || expected.memberAssetIds.length !== roles.size ||
    expected.memberAssetIds.some(assetId => !roles.has(assetId))) throw new ConflictError("system_changed");
  if (!expected.locationIds) return;
  const locations = tx.select({ id: systemLocation.locationId }).from(systemLocation)
    .where(eq(systemLocation.systemId, id)).all();
  const ids = new Set(expected.locationIds);
  if (ids.size !== locations.length || locations.some(row => !ids.has(row.id))) throw new ConflictError("system_changed");
}

function requireCurrentEquipment(tx: Db, ids: string[]): void {
  if (ids.length === 0) return;
  const current = tx.select({ id: asset.id }).from(asset).where(and(
    inArray(asset.id, ids),
    isNull(asset.replacedByAssetId),
    inArray(asset.status, ["planned", "installed"]),
  )).all();
  if (current.length !== ids.length) throw new ConflictError("equipment_changed");
}

/** A directory review must cover exactly the submitted units, in any order. */
function requireReviewedSymbols(tx: Db, ids: string[], review: UpsertSystemInput["expectedSymbols"]): void {
  if (!review) return;
  const expected = new Map(review.map(row => [row.assetId, row.houseSymbol]));
  if (review.length !== ids.length || expected.size !== ids.length || ids.some(id => !expected.has(id))) {
    throw new ConflictError("equipment_changed");
  }
  const symbols = equipmentHouseSymbols(tx, ids);
  if (ids.some(id => expected.get(id) !== (symbols.get(id) ?? null))) throw new ConflictError("equipment_changed");
}

function requireHouseGroup(
  tx: Db, accountId: string, ids: string[], input: Pick<UpsertSystemInput, "expectedHouseGroup" | "expectedImport">,
): void {
  const review = input.expectedHouseGroup;
  if (!review) return;
  if (accountId !== review.accountId) throw new HttpError(403, "account_changed");
  if (input.expectedImport || !houseSymbolGroups.some(group => group.value === review.group)) {
    throw new ConflictError("house_group_changed");
  }
  const expected = new Map(review.rows.map(row => [row.assetId, row.reviewHash]));
  if (review.rows.length !== ids.length || expected.size !== ids.length || ids.some(id => !expected.has(id))) {
    throw new ConflictError("house_group_changed");
  }
  const current = houseGroupCandidates(tx, ids);
  if (current.length !== ids.length || current.some(row =>
    !matchesSymbol(review.group, row.houseSymbol) || expected.get(row.id) !== row.reviewHash)) {
    throw new ConflictError("house_group_changed");
  }
}

function requireImportedEquipment(
  tx: Db, accountId: string, review: UpsertSystemInput["expectedImport"], ids: string[],
  members?: ReadonlyMap<string, string | null>,
): void {
  if (!review) return;
  if (accountId !== review.accountId) throw new ConflictError("ha_link_account_changed");
  const verified = verifiedImportAssetIds(tx, review, nowMs());
  const submitted = new Set(ids);
  if (!verified || ids.some(id => !verified.includes(id)) ||
    verified.some(id => !submitted.has(id) && !members?.has(id))) {
    throw new ConflictError("ha_import_unavailable");
  }
}

/** Only rooms selected via the shortcut depend on equipment. Manual coverage is independent. */
function requireCoverageSources(tx: Db, members: string[], locations: string[], sources: UpsertSystemInput["coverageSources"]) {
  if (!sources?.length) return;
  const ids = sources.map(source => source.assetId);
  if (new Set(ids).size !== ids.length ||
    sources.some(row => !members.includes(row.assetId) || !locations.includes(row.locationId))) {
    throw new ConflictError("equipment_changed");
  }
  const current = new Map(systemEquipmentOptions(tx, ids).map(row => [row.id, row.coverageRoomId]));
  if (sources.some(row => current.get(row.assetId) !== row.locationId)) throw new ConflictError("equipment_changed");
}

function revalidateSystems(): void {
  revalidatePath("/equipment/systems");
  revalidatePath("/equipment");
  revalidatePath("/(app)/equipment/[assetId]", "page");
}

type SystemRequest = { expectedAccountId?: string; idempotencyKey?: string };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Leave only legacy keys visible to the generic action replay lookup. The next check
 * must run for every account-bound request, including a retry after a lost reply. */
function submission<T extends SystemRequest>(input: T) {
  return { input, idempotencyKey: input.expectedAccountId ? undefined : input.idempotencyKey };
}

function saveSystem<R extends { systemId: string }>(
  operation: "save" | "add", userId: string, input: SystemRequest, save: (tx: Db) => R,
) {
  if (input.expectedAccountId && input.expectedAccountId !== userId) throw new HttpError(403, "account_changed");
  const receipt = input.expectedAccountId ? {
    key: SYSTEM_SAVE_RECEIPT_PREFIX + digest([userId, input.idempotencyKey]),
    payload: digest([operation, input]),
  } : null;
  const result = mapDomainErrors(() => writeTx(getDb().db, tx => {
    if (!receipt) return save(tx);
    const row = tx.select().from(idempotencyKey).where(eq(idempotencyKey.key, receipt.key)).get();
    if (row) {
      if (row.userId !== userId) throw new HttpError(403, "account_changed");
      const saved = JSON.parse(row.responseJson) as { payload: string; result: R };
      if (saved.payload !== receipt.payload) {
        throw new ConflictError("system_request_conflict", "This request already saved different details.", {
          systemId: saved.result.systemId,
        });
      }
      return saved.result;
    }
    const result = save(tx);
    tx.insert(idempotencyKey).values({
      key: receipt.key, userId, createdAtMs: nowMs(),
      responseJson: JSON.stringify({ payload: receipt.payload, result }),
    }).run();
    return result;
  }));
  revalidateSystems();
  return result;
}

export const upsertSystem = action(
  upsertSystemInput.transform(input => submission(input)),
  ({ input }, session) =>
    saveSystem("save", session.user.id, input, tx => {
      const ctx = userContext(session, tx);
      const id = input.systemId ?? newId();
      const before = input.systemId ? tx.select().from(system).where(eq(system.id, id)).get() : null;
      if (input.systemId && !before) throw new ConflictError("system_changed");
      const roles = before ? memberRoles(tx, id) : new Map<string, string | null>();

      if (input.expected) requireReviewedSystem(tx, id, before?.updatedAtMs, roles, input.expected);

      const ids = input.members.map((member) => member.assetId);
      if (input.expectedHouseGroup) {
        if (before || input.status !== "active") throw new ConflictError("house_group_changed");
        requireHouseGroup(tx, session.user.id, ids, input);
      }
      if (before && input.expectedImport) throw new ConflictError("ha_import_unavailable");
      requireImportedEquipment(tx, session.user.id, input.expectedImport, ids);
      if (new Set(ids).size !== ids.length) {
        throw new ValidationError("duplicate_member", "a unit can only be listed once in a system");
      }
      // Existing out-of-service units remain editable until explicitly removed.
      requireCurrentEquipment(tx, ids.filter((assetId) => !roles.has(assetId)));
      requireReviewedSymbols(tx, ids, input.expectedSymbols);
      const locations = [...new Set(input.locationIds)];
      requireCoverageSources(tx, ids, locations, input.coverageSources);
      if (locations.length > 0 && tx.select({ id: location.id }).from(location)
        .where(inArray(location.id, locations)).all().length !== locations.length) {
        throw new ConflictError("equipment_location_unavailable");
      }

      // House groups require a distinct name. Other callers can explicitly review all matches.
      // Omission preserves older callers, and pre-existing duplicates can still be maintained.
      const reviewed = input.expectedHouseGroup ? [] : input.reviewedActiveNames;
      if (reviewed && input.status === "active") {
        const key = systemNameKey(input.name);
        if (before?.status !== "active" || systemNameKey(before.name) !== key) {
          const matches = tx.select({ id: system.id, name: system.name }).from(system)
            .where(eq(system.status, "active")).all()
            .filter(row => row.id !== id && systemNameKey(row.name) === key);
          const expected = new Set(reviewed);
          if (matches.length !== expected.size || matches.some(row => !expected.has(row.id))) {
            throw new ConflictError("system_name_taken");
          }
        }
      }

      const at = nowMs();
      if (!before) {
        tx.insert(system)
          .values({
            id,
            name: input.name,
            kind: input.kind,
            status: input.status,
            description: input.description ?? null,
            createdAtMs: at,
            createdBy: ctx.actorUserId,
            updatedAtMs: at,
            updatedBy: ctx.actorUserId,
          })
          .run();
      } else {
        tx.update(system)
          .set({
            name: input.name,
            kind: input.kind,
            status: input.status,
            description: input.description ?? null,
            updatedAtMs: Math.max(at, before.updatedAtMs + 1),
            updatedBy: ctx.actorUserId,
          })
          .where(eq(system.id, id))
          .run();
      }

      tx.delete(systemAsset).where(eq(systemAsset.systemId, id)).run();
      if (input.members.length > 0) {
        tx.insert(systemAsset).values(input.members.map(({ assetId, role }) => ({
          systemId: id,
          assetId,
          role: role === undefined ? roles.get(assetId) ?? null : role,
        }))).run();
      }

      tx.delete(systemLocation).where(eq(systemLocation.systemId, id)).run();
      if (locations.length > 0) {
        tx.insert(systemLocation).values(locations.map((locationId) => ({ systemId: id, locationId }))).run();
      }

      writeAudit(tx, ctx, {
        entityTable: "system",
        entityId: id,
        action: before ? "updated" : "created",
        summary: `system ${input.name} with ${input.members.length} unit(s) across ${locations.length} location(s)`,
        requestId: input.idempotencyKey,
      });
      return { systemId: id };
    }),
);

/** A list selection adds links only. It never replaces membership or the rooms served. */
export const addSystemMembers = action(
  addSystemMembersInput.transform(input => submission(input)),
  ({ input }, session) =>
    saveSystem("add", session.user.id, input, tx => {
      const { systemId, assetIds } = input;
      const ctx = userContext(session, tx);
      const row = tx.select().from(system).where(eq(system.id, systemId)).get();
      const target = input.expectedTarget;
      if (row?.status !== "active" || (target && (target.name !== row.name || target.kind !== row.kind))) {
        throw new ConflictError("system_changed");
      }
      requireHouseGroup(tx, session.user.id, assetIds, input);
      requireCurrentEquipment(tx, assetIds);
      requireReviewedSymbols(tx, assetIds, input.expectedSymbols);
      const roles = memberRoles(tx, systemId);
      requireImportedEquipment(tx, session.user.id, input.expectedImport, assetIds, roles);
      const additions = assetIds.filter((assetId) => !roles.has(assetId));
      if (additions.length === 0) return { systemId, addedCount: 0 };
      if (roles.size + additions.length > SYSTEM_MEMBER_LIMIT) throw new ConflictError("system_full");

      tx.insert(systemAsset).values(additions.map((assetId) => ({ systemId, assetId }))).run();
      tx.update(system).set({
        updatedAtMs: Math.max(nowMs(), row.updatedAtMs + 1),
        updatedBy: ctx.actorUserId,
      }).where(eq(system.id, systemId)).run();
      writeAudit(tx, ctx, {
        entityTable: "system",
        entityId: systemId,
        action: "updated",
        summary: `added ${additions.length} unit(s) to ${row.name}`,
        changes: { memberAssetIds: [[...roles.keys()], [...roles.keys(), ...additions]] },
        requestId: input.idempotencyKey,
      });
      return { systemId, addedCount: additions.length };
    }),
);

export const deleteSystem = freshAction(deleteSystemInput, async (input, session) => {
  if (input.expectedAccountId !== session.user.id) throw new HttpError(403, "account_changed");
  const { db } = getDb();
  mapDomainErrors(() =>
    writeTx(db, (tx) => {
      const ctx = userContext(session, tx);
      const row = tx.select().from(system).where(eq(system.id, input.systemId)).get();
      if (!row) throw new NotFoundError("system", input.systemId);
      requireReviewedSystem(tx, row.id, row.updatedAtMs, memberRoles(tx, row.id), input.expected);
      const plan = tx
        .select({ id: maintenancePlan.id, title: maintenancePlan.title })
        .from(maintenancePlan)
        .where(eq(maintenancePlan.systemId, input.systemId))
        .get();
      if (plan) {
        throw new ValidationError(
          "system_has_plans",
          `“${plan.title}” references this system`,
          { planId: plan.id },
        );
      }
      // Occurrences retain their original target after a plan changes and can be one-off work.
      const work = tx.select({ id: maintenanceOccurrence.id }).from(maintenanceOccurrence)
        .where(eq(maintenanceOccurrence.systemId, input.systemId)).get();
      if (work) {
        throw new ValidationError("system_has_work", "a task references this system", { taskId: work.id });
      }
      // The route FK would silently clear history, and project links have no FK to a system.
      const route = tx.select({ id: infraRoute.id }).from(infraRoute)
        .where(eq(infraRoute.systemId, input.systemId)).get();
      if (route) {
        throw new ValidationError("system_has_routes", "a route references this system", { routeId: route.id });
      }
      const link = tx.select({ projectId: projectLink.projectId }).from(projectLink)
        .where(and(eq(projectLink.entityKind, "system"), eq(projectLink.entityId, input.systemId))).get();
      if (link) {
        throw new ValidationError("system_has_projects", "a project references this system", { projectId: link.projectId });
      }
      // `system_asset` / `system_location` cascade; the system row itself is the only delete.
      tx.delete(system).where(eq(system.id, input.systemId)).run();
      writeAudit(tx, ctx, {
        entityTable: "system",
        entityId: input.systemId,
        action: "deleted",
        summary: `system ${row.name} deleted`,
      });
    }),
  );
  revalidateSystems();
  return { ok: true as const };
});
