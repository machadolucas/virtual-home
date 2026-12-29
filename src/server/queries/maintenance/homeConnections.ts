import "server-only";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { asset, attachmentLink } from "@/db/schema";

/** One example that actually opens on a unit's manual. Do not infer links from a model name. */
export function equipmentWithManual(db: Db) {
  return db.select({ id: asset.id, name: asset.name })
    .from(attachmentLink)
    .innerJoin(asset, eq(asset.id, attachmentLink.entityId))
    .where(and(
      eq(attachmentLink.entityKind, "asset"), eq(attachmentLink.role, "manual"),
      eq(asset.status, "installed"), isNull(asset.replacedByAssetId), eq(asset.isVirtual, false),
    ))
    .orderBy(desc(asset.updatedAtMs), asc(asset.id))
    .limit(1).get() ?? null;
}
