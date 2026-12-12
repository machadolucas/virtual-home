import { z } from "zod";
import { getDb, readTx } from "@/db/client";
import { haControlCommandSchema } from "@/domain/haControl";
import { authed, HttpError, notFound } from "@/server/api/handler";
import { readEquipmentHaControls } from "@/server/ha/control";
import { linkedDeviceReadings } from "@/server/queries/ha/equipmentDevices";
import { runOperation } from "@/server/operations/core";
import { queueHaControl } from "@/server/operations/ha/control";
type Ctx={params:Promise<{assetId:string}>};
export const dynamic="force-dynamic";
const inputSchema=z.object({requestId:z.uuid(),registryId:z.string().min(1).max(255),command:haControlCommandSchema}).strict();
const noStore={"Cache-Control":"private, no-store",Vary:"Cookie"} as const;
export const GET = authed<Ctx>(async (session, request, context) => {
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
export const POST=authed<Ctx>(async(session,req,ctx)=>{const {assetId}=await ctx.params;const input=inputSchema.parse(await req.json());const {data}=runOperation(queueHaControl,{...input,assetId},session);return Response.json(data,{status:202,headers:noStore});});
