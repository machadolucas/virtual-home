import { getDb, readTx } from "@/db/client";
import { authed, HttpError, notFound } from "@/server/api/handler";
import { readEquipmentHaControls } from "@/server/ha/control";
import { linkedDeviceReadings } from "@/server/queries/ha/equipmentDevices";
import { runOperation } from "@/server/operations/core";
import { queueHaControl } from "@/server/operations/ha/control";
import { checkControlAccount } from "./receipt";
type Ctx={params:Promise<{assetId:string}>};
export const dynamic="force-dynamic";
const inputSchema = queueHaControl.input.omit({ assetId: true });
const noStore={"Cache-Control":"private, no-store",Vary:"Cookie"} as const;
export const GET = authed<Ctx>(async (session, request, context) => {
  checkControlAccount(request, session.user.id);
  const account = request.headers.get("x-vh-equipment-readings");
  if (account !== null && account !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const { assetId } = await context.params;
  const data = readTx(getDb().db, tx => {
    const controls = readEquipmentHaControls(tx, assetId);
    if (!controls) throw notFound("equipment_not_found");
    return account ? { ...controls, readings: linkedDeviceReadings(tx, assetId) } : controls;
  });
  return Response.json(data, { headers: noStore });
});
export const POST = authed<Ctx>(async (session, req, ctx) => {
  checkControlAccount(req, session.user.id);
  const { assetId } = await ctx.params;
  const input = inputSchema.parse(await req.json());
  const { data } = runOperation(queueHaControl, { ...input, assetId }, session);
  return Response.json(data, { status: 202, headers: noStore });
});
