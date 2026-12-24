import { z } from "zod";
import { authed } from "@/server/api/handler";
import { checkControlAccount, receiptResponse } from "@/app/api/equipment/[assetId]/controls/receipt";

type Ctx = { params: Promise<{ requestId: string }> };
export const dynamic = "force-dynamic";

export const GET = authed<Ctx>(async (session, request, context) => {
  checkControlAccount(request, session.user.id);
  const { requestId } = await context.params;
  return receiptResponse(null, session.user.id, { requestId: z.uuid().parse(requestId) });
});
