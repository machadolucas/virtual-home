import { getDb, readTx } from "@/db/client";
import { authed } from "@/server/api/handler";
import { currentPackageForRequest, NO_STORE } from "@/server/house-model/http";
import { careDirectory } from "@/server/queries/maintenance/careDirectory";

export const GET = authed<{ params: Promise<{ modelId: string }> }>(async (session, _req, ctx) => {
  const { modelId } = await ctx.params;
  const pkg = await currentPackageForRequest(modelId);
  const index = readTx(getDb().db, db => careDirectory(db, modelId, pkg.fingerprint, session.user.id));
  return Response.json(index, { headers: NO_STORE });
});
