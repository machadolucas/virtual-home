import { z } from "zod";
import { getDb, readTx } from "@/db/client";
import { authed, HttpError } from "@/server/api/handler";
import { missingRepairSource, readRepairChoices } from "@/server/queries/assets/repair";

const input = z.object({ link: z.string().min(1).max(200), q: z.string().max(160).default(""),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1) });

export const GET = authed<{ params: Promise<{ assetId: string }> }>(async (session, request, context) => {
  if (request.headers.get("x-vh-account") !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const { assetId } = await context.params;
  const { link, q, page } = input.parse(Object.fromEntries(new URL(request.url).searchParams));
  const { db } = getDb();
  const choices = readTx(db, tx => {
    const source = missingRepairSource(tx, assetId, link);
    if (!source) throw new HttpError(409, "ha_repair_changed");
    return readRepairChoices(tx, source, { query: q, page });
  });
  return Response.json(choices, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
});
