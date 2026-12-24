import "server-only";

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { haArea, haDevice, haEntity, location, locationMapping } from "@/db/schema";
import { isLightingScene, type HaScene, type HaScenesResponse } from "@/domain/haControl";
import { isHaConnected } from "./control";

export interface SceneEntry extends HaScene {
  entityId: string;
}

/**
 * Lighting scenes with the model room their area is confirmed as. `isLightingScene` decides which
 * ones are safe to offer. Suggested mappings don't count: nobody has said that they are right.
 */
export function readScenes(tx: Db): { connected: boolean; entries: SceneEntry[] } {
  const rows = tx
    .select({
      registryId: haEntity.registryId,
      entityId: haEntity.entityId,
      name: haEntity.name,
      originalName: haEntity.originalName,
      platform: haEntity.platform,
      manufacturer: haDevice.manufacturer,
      liveState: haEntity.liveState,
      liveRestored: haEntity.liveRestored,
      areaName: haArea.name,
      roomId: location.modelNodeId,
    })
    .from(haEntity)
    .leftJoin(haDevice, eq(haDevice.deviceId, haEntity.deviceId))
    .leftJoin(
      haArea,
      and(
        eq(haArea.areaId, sql`coalesce(${haEntity.areaId}, ${haDevice.areaId})`),
        isNull(haArea.removedAtMs),
      ),
    )
    .leftJoin(
      locationMapping,
      and(
        eq(locationMapping.haKind, "area"),
        eq(locationMapping.source, "confirmed"),
        eq(locationMapping.haId, haArea.areaId),
      ),
    )
    .leftJoin(location, eq(location.id, locationMapping.locationId))
    .where(
      and(
        eq(haEntity.domain, "scene"),
        isNull(haEntity.removedAtMs),
        isNull(haEntity.disabledBy),
        isNull(haEntity.hiddenBy),
        isNull(haEntity.entityCategory),
        isNull(haDevice.disabledBy),
        isNull(haDevice.removedAtMs),
      ),
    )
    .orderBy(asc(haArea.name), asc(haEntity.entityId))
    .all();

  return {
    connected: isHaConnected(tx),
    entries: rows
      .filter((row) => isLightingScene(row.platform, row.manufacturer))
      .map((row) => ({
        registryId: row.registryId,
        entityId: row.entityId,
        name: row.name ?? row.originalName ?? row.entityId,
        roomId: row.roomId,
        areaName: row.areaName,
        // The state is the time of last use, so "unknown" is a scene that nobody has used yet.
        available: row.liveState !== null && row.liveState !== "unavailable" && !row.liveRestored,
      })),
  };
}

export function readScenesResponse(tx: Db): HaScenesResponse {
  const { connected, entries } = readScenes(tx);
  return {
    connected,
    scenes: entries.map(({ registryId, name, roomId, areaName, available }) => ({
      registryId,
      name,
      roomId,
      areaName,
      available,
    })),
  };
}
