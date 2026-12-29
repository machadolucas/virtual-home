import { z } from "zod";
import { getDb, readTx } from "@/db/client";
import { linkTarget } from "@/server/queries/ha/equipmentDevices";
import { authed, HttpError, notFound } from "@/server/api/handler";
import { listLinkableEntities } from "@/server/queries/ha/registry";

export const dynamic = "force-dynamic";
const input = z.object({ q: z.string().max(160), page: z.coerce.number().int().min(1).max(1_000_000) });
export const GET = authed<{ params: Promise<{ assetId: string }> }>(async (session, request, context) => {
  if (request.headers.get("x-vh-account") !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const { assetId } = await context.params;
  const params = new URL(request.url).searchParams;
  const { q, page } = input.parse({ q: params.get("q") ?? "", page: params.get("page") ?? 1 });
  const result = readTx(getDb().db, tx => {
    const target = linkTarget(tx, assetId);
    if (!target) throw notFound("equipment_not_found");
    const size = 20;
    const { entities, truncated } = listLinkableEntities(tx, { assetId, query: q, offset: (page - 1) * size, limit: size });
    return { equipment: target.name, location: target.location, entities, hasMore: truncated };
  });
  return Response.json(result, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
});
