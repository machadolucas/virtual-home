import "server-only";
import { asc, eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { system, systemAsset, type SystemKind } from "@/db/schema/assets";

export interface SystemChoice {
  id: string;
  name: string;
  kind: SystemKind;
  memberAssetIds: string[];
}

/** Include empty systems and count every existing member against capacity. */
export function listSystemChoices(db: Db): SystemChoice[] {
  const rows = db
    .select({ id: system.id, name: system.name, kind: system.kind, assetId: systemAsset.assetId })
    .from(system)
    .leftJoin(systemAsset, eq(systemAsset.systemId, system.id))
    .where(eq(system.status, "active"))
    .orderBy(asc(system.name), asc(system.id), asc(systemAsset.assetId))
    .all();
  const choices = new Map<string, SystemChoice>();
  for (const { assetId, ...details } of rows) {
    let choice = choices.get(details.id);
    if (!choice) {
      choice = { ...details, memberAssetIds: [] };
      choices.set(details.id, choice);
    }
    if (assetId !== null) choice.memberAssetIds.push(assetId);
  }
  return [...choices.values()];
}
