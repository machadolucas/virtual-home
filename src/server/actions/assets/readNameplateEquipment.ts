"use server";

import { z } from "zod";
import { documentEquipmentTargets } from "@/server/documents/service";
import { getDb, readTx } from "@/db/client";
import { action } from "@/server/api/action";
import { HttpError } from "@/server/api/handler";
import { readNameplateUnit, readNameplateUnits } from "@/server/queries/assets/nameplate";

const id = z.string().min(1).max(128);
export const readNameplateEquipment = action(z.strictObject({
  fileId: id, expectedAccountId: id, link: z.strictObject({ id, assetId: id }).optional(),
}), (input, session) => {
  if (input.expectedAccountId !== session.user.id) throw new HttpError(403, "filing_account_changed");
  return readTx(getDb().db, db => {
    const exact = input.link && readNameplateUnit(db, { fileId: input.fileId, assetId: input.link.assetId, linkId: input.link.id });
    const rows = input.link ? exact ? [exact] : [] : readNameplateUnits(db, input.fileId);
    if (!rows.length) return [];
    const detail = new Map(documentEquipmentTargets(db, rows.map(row => row.id)).map(row => [row.id, row]));
    return rows.map(({ id: assetId, linkId, name, modelName, serialNumber }) => ({
      assetId, linkId, name, modelName, serialNumber, detail: detail.get(assetId)?.detail, statusLabel: detail.get(assetId)?.statusLabel,
    }));
  });
});
