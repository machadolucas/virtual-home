import { z } from "zod";
import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { asset } from "@/db/schema/assets";
import { authed, HttpError, notFound } from "@/server/api/handler";
import { listLinkableEntities } from "@/server/queries/ha/registry";

export const dynamic = "force-dynamic";
const input = z.object({ q: z.string().max(160), page: z.coerce.number().int().min(1).max(1_000_000) });
export const GET = authed<{ params: Promise<{ assetId: string }> }>(async (session, request, context) => {
  if (request.headers.get("x-vh-account") !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const { assetId } = await context.params;
  const params = new URL(request.url).searchParams;
  const { q, page } = input.parse({ q: params.get("q") ?? "", page: params.get("page") ?? 1 });
  const { db } = getDb();
  if (!db.select({ id: asset.id }).from(asset).where(eq(asset.id, assetId)).get()) throw notFound("equipment_not_found");
  const size = 20;
  const { entities, truncated } = listLinkableEntities(db, { assetId, query: q, offset: (page - 1) * size, limit: size });
  return Response.json({ entities, hasMore: truncated }, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
});
