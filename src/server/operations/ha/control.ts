import "server-only";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getDb, writeTx } from "@/db/client";
import { newId, nowMs } from "@/db/ids";
import { haControlCommand } from "@/db/schema";
import {
  assertSupportedCommand,
  HA_CONTROL_DOMAINS,
  HA_CONTROL_TTL_MS,
  haControlCommandSchema,
} from "@/domain/haControl";
import { HttpError, notFound } from "@/server/api/handler";
import { readEquipmentHaControls } from "@/server/ha/control";
import { readScenes } from "@/server/ha/scenes";
import { markerStillCurrent } from "@/server/ha/placementGuard";
import { defineOperation } from "@/server/operations/core";

export const queueHaControl = defineOperation(z.strictObject({
  assetId: z.string().min(1).max(128),
  requestId: z.uuid(),
  registryId: z.string().min(1).max(255),
  command: haControlCommandSchema,
  placement: z.strictObject({ id: z.string().min(1).max(255), revision: z.string().regex(/^[0-9a-f]{64}$/) }).optional(),
}), (input, session) => {
  const { assetId } = input;
  const at = nowMs();
  const { db } = getDb();

  const commandId = writeTx(db, (tx) => {
    const existing = tx
      .select()
      .from(haControlCommand)
      .where(
        and(
          eq(haControlCommand.requestId, input.requestId),
          eq(haControlCommand.requestedBy, session.user.id),
        ),
      )
      .get();
    if (existing) {
      if (
        existing.assetId !== assetId ||
        existing.entityRegistryId !== input.registryId ||
        existing.commandJson !== JSON.stringify(input.command)
      ) {
        throw new HttpError(409, "request_id_conflict");
      }
      return existing.id;
    }

    if (input.placement && !markerStillCurrent(tx, session.user.id, assetId, input.placement)) {
      throw new HttpError(409, "placement_changed");
    }
    const controls = readEquipmentHaControls(tx, assetId, HA_CONTROL_DOMAINS);
    if (!controls) throw notFound("equipment_not_found");
    if (!controls.connected) throw new HttpError(503, "ha_disconnected");
    const entity = controls.entities.find((candidate) => candidate.registryId === input.registryId);
    if (!entity) throw notFound("linked_control_entity_not_found");
    if (!entity.available) throw new HttpError(409, "entity_unavailable");
    const unsupported = assertSupportedCommand(
      entity.entityId.slice(0, entity.entityId.indexOf(".")),
      entity.capabilities,
      input.command,
    );
    if (unsupported) {
      throw new HttpError(422, "unsupported_capability", undefined, { capability: unsupported });
    }

    const id = newId();
    tx.insert(haControlCommand)
      .values({
        id,
        requestId: input.requestId,
        assetId,
        entityRegistryId: entity.registryId,
        entityIdSnapshot: entity.entityId,
        domain: entity.entityId.slice(0, entity.entityId.indexOf(".")),
        commandJson: JSON.stringify(input.command),
        state: "queued",
        requestedBy: session.user.id,
        createdAtMs: at,
        expiresAtMs: at + HA_CONTROL_TTL_MS,
      })
      .run();
    return id;
  });

  return {commandId,status:"queued" as const,observed:false as const};
});

/** Use a room's lighting scene. Scenes belong to rooms, so there is no equipment to check. */
export const queueHaScene = defineOperation(z.strictObject({
  requestId: z.uuid(),
  registryId: z.string().min(1).max(255),
}), (input, session) => {
  const at = nowMs();
  const command = JSON.stringify({ type: "activate_scene" });
  const commandId = writeTx(getDb().db, (tx) => {
    const existing = tx
      .select()
      .from(haControlCommand)
      .where(
        and(
          eq(haControlCommand.requestId, input.requestId),
          eq(haControlCommand.requestedBy, session.user.id),
        ),
      )
      .get();
    if (existing) {
      if (existing.assetId !== null || existing.entityRegistryId !== input.registryId || existing.commandJson !== command) {
        throw new HttpError(409, "request_id_conflict");
      }
      return existing.id;
    }

    const { connected, entries } = readScenes(tx);
    if (!connected) throw new HttpError(503, "ha_disconnected");
    const scene = entries.find((candidate) => candidate.registryId === input.registryId);
    if (!scene) throw notFound("scene_not_found");
    if (!scene.available) throw new HttpError(409, "entity_unavailable");

    const id = newId();
    tx.insert(haControlCommand)
      .values({
        id,
        requestId: input.requestId,
        assetId: null,
        entityRegistryId: scene.registryId,
        entityIdSnapshot: scene.entityId,
        domain: "scene",
        commandJson: command,
        state: "queued",
        requestedBy: session.user.id,
        createdAtMs: at,
        expiresAtMs: at + HA_CONTROL_TTL_MS,
      })
      .run();
    return id;
  });

  return { commandId, status: "queued" as const, observed: false as const };
});
