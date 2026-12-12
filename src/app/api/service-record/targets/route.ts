import { z } from "zod";
import { getDb, readTx } from "@/db/client";
import { authed } from "@/server/api/handler";
import { serviceRecordTargets } from "@/server/documents/service";
import { NO_STORE } from "@/server/house-model/http";

const fileParam = z.array(z.string().min(1).max(200)).max(1);
export const GET = authed(async (session, request) => {
  const [fileId] = fileParam.parse(new URL(request.url).searchParams.getAll("file"));
  const targets = readTx(getDb().db, db => serviceRecordTargets(db, undefined, fileId));
  return Response.json({ ...targets, accountId: session.user.id }, { headers: NO_STORE });
});
