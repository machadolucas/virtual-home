import { z } from "zod";
import { getDb } from "@/db/client";
import { authed, HttpError } from "@/server/api/handler";
import { readEquipmentSupplies } from "@/server/queries/maintenance/equipmentSupplies";

export const dynamic = "force-dynamic";
export const GET = authed<{ params: Promise<{ assetId: string }> }>(async (session, request, context) => {
  if (request.headers.get("x-vh-account") !== session.user.id) throw new HttpError(403, "plan_material_account_changed");
  const { assetId } = z.object({ assetId: z.string().min(1).max(64) }).parse(await context.params);
  return Response.json(readEquipmentSupplies(getDb().db, assetId), {
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
});
