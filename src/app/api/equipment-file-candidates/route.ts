import { z } from "zod";
import { getDb } from "@/db/client";
import { authed, HttpError } from "@/server/api/handler";
import { NO_STORE } from "@/server/house-model/http";
import { readDocumentLibrary } from "@/server/queries/documents";

const search = z.object({
  equipment: z.string().min(1).max(200), q: z.string().max(200), page: z.coerce.number().int().min(1).max(100000),
});

export const GET = authed(async (session, request) => {
  const params = new URL(request.url).searchParams;
  const input = search.safeParse({ equipment: params.get("equipment"), q: params.get("q") ?? "", page: params.get("page") ?? 1 });
  if (!input.success) throw new HttpError(400, "invalid_request");
  const result = readDocumentLibrary(getDb().db, {
    filesForEquipmentId: input.data.equipment, query: input.data.q.trim(), page: input.data.page, manualsOnly: false,
  });
  return Response.json({
    accountId: session.user.id, page: result.page, lastPage: result.lastPage,
    files: result.rows.flatMap(row => row.file ? [{
      id: row.id, name: row.name, filename: row.file.originalFilename, format: row.info, manual: Boolean(row.manual),
      equipment: row.matchingEquipment ?? row.equipmentNames?.[0], others: Math.max(0, (row.equipmentNames?.length ?? 0) - 1),
    }] : []),
  }, { headers: NO_STORE });
});
