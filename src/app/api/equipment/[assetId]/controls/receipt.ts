import { getDb } from "@/db/client";
import { HttpError, notFound } from "@/server/api/handler";
import { readHaControlStatus } from "@/server/ha/control";

export function checkControlAccount(req: Request, userId: string) {
  const account = req.headers.get("x-vh-control-account");
  if (account !== null && account !== userId) throw new HttpError(403, "ha_link_account_changed");
}

/** `assetId` is null for a scene. */
export function receiptResponse(assetId: string | null, userId: string, key: { commandId: string } | { requestId: string }) {
  const result = readHaControlStatus(getDb().db, assetId, userId, key);
  if (!result) throw notFound("control_command_not_found");
  const { error, ...receipt } = result;
  return Response.json({ ...receipt, ...(error ? { error } : {}), observed: false }, {
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
}
