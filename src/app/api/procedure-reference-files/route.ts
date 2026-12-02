import { z } from "zod";
import { getDb } from "@/db/client";
import { authed, HttpError } from "@/server/api/handler";
import { NO_STORE } from "@/server/house-model/http";
import { referenceFilePage } from "@/server/queries/documents";

const query = z.object({ q: z.string().max(200), page: z.coerce.number().int().min(1).max(100000) });

export const GET = authed(async (_session, request) => {
  const params = new URL(request.url).searchParams;
  const parsed = query.safeParse({ q: params.get("q") ?? "", page: params.get("page") ?? 1 });
  if (!parsed.success) throw new HttpError(400, "invalid_request");
  return Response.json(referenceFilePage(getDb().db, parsed.data.q.trim(), parsed.data.page), { headers: NO_STORE });
});
