import { getDb } from "@/db/client";
import { authed } from "@/server/api/handler";
import { currentPackageForRequest, NO_STORE } from "@/server/house-model/http";
import { infrastructureSnapshot } from "@/server/queries/infrastructure/snapshot";

type Context = { params: Promise<{ modelId: string }> };

export const GET = authed<Context>(async (session, _request, context) => {
  const { modelId } = await context.params;
  const pkg = await currentPackageForRequest(modelId);
  return Response.json(infrastructureSnapshot(getDb().db, pkg, session.user.id), {
    headers: NO_STORE,
  });
});
