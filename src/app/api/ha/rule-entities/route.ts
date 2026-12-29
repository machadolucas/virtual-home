import { z } from "zod";
import { getDb } from "@/db/client";
import { authed, HttpError } from "@/server/api/handler";
import { listLinkableEntities } from "@/server/queries/ha/registry";

export const dynamic = "force-dynamic";
const input = z.object({
  q: z.string().max(160),
  page: z.coerce.number().int().min(1).max(1_000_000),
  battery: z.enum(["0", "1"]),
});

export const GET = authed<{ params: Promise<Record<string, never>> }>(async (session, request) => {
  if (request.headers.get("x-vh-account") !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const params = new URL(request.url).searchParams;
  const { q, page, battery } = input.parse({
    q: params.get("q") ?? "",
    page: params.get("page") ?? 1,
    battery: params.get("battery") ?? "0",
  });
  const size = 20;
  const { entities, truncated } = listLinkableEntities(getDb().db, {
    query: q, canonicalOnly: battery === "1", offset: (page - 1) * size, limit: size,
  });
  return Response.json({ entities, hasMore: truncated }, {
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
});
