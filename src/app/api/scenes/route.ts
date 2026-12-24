/**
 * GET  /api/scenes — lighting scenes and the rooms they belong to.
 * POST /api/scenes — use one. The worker sends it; the receipt never claims what the lamps did.
 */
import { getDb, readTx } from "@/db/client";
import { authed } from "@/server/api/handler";
import { readScenesResponse } from "@/server/ha/scenes";
import { runOperation } from "@/server/operations/core";
import { queueHaScene } from "@/server/operations/ha/control";
import { checkControlAccount } from "@/app/api/equipment/[assetId]/controls/receipt";

type Ctx = { params: Promise<Record<string, never>> };
export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "private, no-store", Vary: "Cookie" } as const;

export const GET = authed<Ctx>(async (session, request) => {
  checkControlAccount(request, session.user.id);
  return Response.json(readTx(getDb().db, readScenesResponse), { headers: NO_STORE });
});

export const POST = authed<Ctx>(async (session, request) => {
  checkControlAccount(request, session.user.id);
  const { data } = runOperation(queueHaScene, await request.json(), session);
  return Response.json(data, { status: 202, headers: NO_STORE });
});
