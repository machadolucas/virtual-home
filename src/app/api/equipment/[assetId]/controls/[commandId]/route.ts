import { z } from "zod";
import { authed } from "@/server/api/handler";
import { checkControlAccount, receiptResponse } from "../receipt";

type Ctx = { params: Promise<{ assetId: string; commandId: string }> };
export const dynamic = "force-dynamic";

export const GET = authed<Ctx>(async (session, request, context) => {
  checkControlAccount(request, session.user.id);
  const { assetId, commandId } = await context.params;
  return receiptResponse(z.string().min(1).max(128).parse(assetId), session.user.id, {
    commandId: z.string().min(1).max(128).parse(commandId),
  });
});
