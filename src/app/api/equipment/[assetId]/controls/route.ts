import { getDb, readTx } from "@/db/client";
import { HA_BASIC_CONTROL_DOMAINS, isHaControlDomain, type HaControlDomain } from "@/domain/haControl";
import { authed, HttpError, notFound } from "@/server/api/handler";
import { readEquipmentHaControls } from "@/server/ha/control";
import { linkedDeviceReadings } from "@/server/queries/ha/equipmentDevices";
import { runOperation } from "@/server/operations/core";
import { queueHaControl } from "@/server/operations/ha/control";
import { checkControlAccount } from "./receipt";
type Ctx={params:Promise<{assetId:string}>};
export const dynamic="force-dynamic";
const inputSchema = queueHaControl.input.omit({ assetId: true });
/** `?kinds=climate,fan` adds kinds to lights and switches. Unknown names are ignored. */
function wantedKinds(request: Request): HaControlDomain[] {
  const asked = (new URL(request.url).searchParams.get("kinds") ?? "").split(",").filter(isHaControlDomain);
  return [...new Set([...HA_BASIC_CONTROL_DOMAINS, ...asked])];
}
const noStore={"Cache-Control":"private, no-store",Vary:"Cookie"} as const;
export const GET = authed<Ctx>(async (session, request, context) => {
  checkControlAccount(request, session.user.id);
  const account = request.headers.get("x-vh-equipment-readings");
  if (account !== null && account !== session.user.id) throw new HttpError(403, "ha_link_account_changed");
  const { assetId } = await context.params;
  const data = readTx(getDb().db, tx => {
    const controls = readEquipmentHaControls(tx, assetId, wantedKinds(request));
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
