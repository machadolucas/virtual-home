import { z } from "zod";
import { getDb, readTx } from "@/db/client";
import { authed, HttpError } from "@/server/api/handler";
import { equipmentDeviceChoices, linkTarget } from "@/server/queries/ha/equipmentDevices";

const input = z.object({
  q: z.string().max(160).default(""),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
});
export const GET = authed<{ params: Promise<{ assetId: string }> }>(async (session, request, context) => {
  if (request.headers.get("x-vh-account") !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const { assetId } = await context.params;
  const { q, page } = input.parse(Object.fromEntries(new URL(request.url).searchParams));
  const result = readTx(getDb().db, tx => {
    const target = linkTarget(tx, assetId);
    if (!target) throw new HttpError(409, "ha_device_changed");
    return equipmentDeviceChoices(tx, target, { query: q, page });
  });
  return Response.json(result, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
});
