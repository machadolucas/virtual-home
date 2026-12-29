import "server-only";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { newId } from "@/db/ids";
import { assetHaLink, haDevice, haEntity, haEntityState, type HaLinkRole } from "@/db/schema";
import { ConflictError, NotFoundError, ValidationError } from "@/domain/errors";
import { writeAudit, type DomainContext } from "@/domain/inventory";
import { isBatteryPercentage } from "@/features/assets/equipmentEntityRole";
import { batteryReadingMetadata } from "@/server/queries/ha/registry";

/**
 * Writes that create an `asset_ha_link` row.
 *
 * Not a `"use server"` module: those may only export async functions, and these are synchronous
 * helpers called from inside an already-open `writeTx`. Both the equipment actions and the
 * HA-import actions use them, so they live here rather than being written twice.
 */

/**
 * Insert an entity link, carrying the snapshots across from the registry cache.
 *
 * The snapshots are informational only (AGENTS.md rule 8 — the FK is the registry id) but they are
 * what makes a relink suggestion possible after the registry entry disappears. So they are
 * captured at link time rather than looked up later from a row that no longer exists.
 */
export function insertEntityLink(
  tx: Db,
  ctx: DomainContext,
  input: {
    assetId: string;
    registryId: string;
    role: HaLinkRole;
    notes?: string | null;
    atMs: number;
  },
): string {
  const entity = tx
    .select({
      removedAtMs: haEntity.removedAtMs, entityId: haEntity.entityId,
      uniqueId: haEntity.uniqueId, platform: haEntity.platform, domain: haEntity.domain,
      ...batteryReadingMetadata(),
    })
    .from(haEntity)
    .leftJoin(haEntityState, and(eq(haEntityState.registryId, haEntity.registryId), eq(haEntityState.entityId, haEntity.entityId)))
    .where(eq(haEntity.registryId, input.registryId))
    .get();
  if (!entity) throw new NotFoundError("ha_entity", input.registryId);
  if (entity.removedAtMs !== null) throw new ValidationError("entity_removed", "entity removed");
  if (input.role === "battery_level" && !isBatteryPercentage(entity)) {
    throw new ValidationError("ha_battery_incompatible", "Choose a battery sensor that reports a percentage.");
  }
  const duplicate = tx.select().from(assetHaLink).where(and(
    eq(assetHaLink.assetId, input.assetId), eq(assetHaLink.haEntityRegistryId, input.registryId),
  )).get();
  if (duplicate) throw new ConflictError("entity_already_linked", "entity already linked to this equipment");
  if (input.role === "primary" || input.role === "battery_level") {
    const occupied = tx.select().from(assetHaLink).where(and(
      eq(assetHaLink.assetId, input.assetId), eq(assetHaLink.role, input.role),
    )).get();
    if (occupied) {
      if (input.role === "primary" && occupied.linkKind === "device") {
        tx.update(assetHaLink).set({ role: "status", updatedAtMs: input.atMs, updatedBy: ctx.actorUserId })
          .where(eq(assetHaLink.id, occupied.id)).run();
        writeAudit(tx, ctx, { entityTable: "asset_ha_link", entityId: occupied.id,
          action: "updated", summary: "kept device association as status; primary now represents an entity" });
      } else {
        throw new ConflictError("ha_role_taken", "this equipment already has that unique entity role");
      }
    }
  }
  const id = newId();
  tx.insert(assetHaLink)
    .values({
      id,
      assetId: input.assetId,
      linkKind: "entity",
      haDeviceId: null,
      haEntityRegistryId: input.registryId,
      role: input.role,
      entityIdSnapshot: entity.entityId,
      uniqueIdSnapshot: entity.uniqueId,
      platformSnapshot: entity.platform,
      linkState: "active",
      linkStateChangedAtMs: input.atMs,
      notes: input.notes ?? null,
      createdAtMs: input.atMs,
      createdBy: ctx.actorUserId,
      updatedAtMs: input.atMs,
      updatedBy: ctx.actorUserId,
    })
    .run();
  writeAudit(tx, ctx, {
    entityTable: "asset_ha_link",
    entityId: id,
    action: "created",
    summary: `linked ${entity.entityId} as ${input.role}`,
  });
  return id;
}

/** Insert a device-level link. `link_kind='device'` forbids an entity id (`ck_asset_ha_link_target`). */
export function insertDeviceLink(
  tx: Db,
  ctx: DomainContext,
  input: {
    assetId: string;
    deviceId: string;
    importedTitle?: string;
    role: HaLinkRole;
    notes?: string | null;
    atMs: number;
  },
): string {
  const device = tx
    .select()
    .from(haDevice)
    .where(eq(haDevice.deviceId, input.deviceId))
    .get();
  if (!device) throw new NotFoundError("ha_device", input.deviceId);
  if (device.removedAtMs !== null) throw new ValidationError("device_removed", "device removed");
  if (input.role === "battery_level") {
    throw new ValidationError("ha_battery_incompatible", "Choose a battery sensor that reports a percentage.");
  }
  const existing = tx.select().from(assetHaLink).where(and(
    eq(assetHaLink.assetId, input.assetId), eq(assetHaLink.haDeviceId, input.deviceId),
  )).get();
  if (existing) {
    if (existing.linkState === "active" || existing.linkState === "renamed") return existing.id;
    throw new ConflictError("device_already_linked", "restore or remove the existing device link first");
  }
  const occupied = input.role === "primary"
    ? tx.select().from(assetHaLink).where(and(eq(assetHaLink.assetId, input.assetId), eq(assetHaLink.role, input.role))).get()
    : undefined;
  const role = occupied ? "status" : input.role;
  const id = newId();
  tx.insert(assetHaLink)
    .values({
      id,
      assetId: input.assetId,
      linkKind: "device",
      haDeviceId: input.deviceId,
      importedDeviceName: input.importedTitle && input.importedTitle === (device.nameByUser ?? device.name)
        ? input.importedTitle : null,
      haEntityRegistryId: null,
      role,
      entityIdSnapshot: null,
      uniqueIdSnapshot: null,
      platformSnapshot: null,
      linkState: "active",
      linkStateChangedAtMs: input.atMs,
      notes: input.notes ?? null,
      createdAtMs: input.atMs,
      createdBy: ctx.actorUserId,
      updatedAtMs: input.atMs,
      updatedBy: ctx.actorUserId,
    })
    .run();
  writeAudit(tx, ctx, {
    entityTable: "asset_ha_link",
    entityId: id,
    action: "created",
    summary: `linked device ${device.nameByUser ?? device.name ?? input.deviceId} as ${role}`,
  });
  return id;
}
